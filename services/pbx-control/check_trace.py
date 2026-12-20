import sipcapture as s, uuid, time
tid,other,trunk,call=[str(uuid.uuid4()) for _ in range(4)]
class C:
    tenants={tid:"sample.invalid",other:"test.invalid"}
    def trunks(self):return {trunk:{"tenant_id":tid}}
x=s.Capture(C(),'127.0.0.2')
def message(method='REGISTER',status=None):
    line=f'{method} sip:1:dummy@sample.invalid SIP/2.0' if not status else f'SIP/2.0 {status} Test'
    return (line+'\r\nVia: SIP/2.0/TLS sample.invalid\r\nFrom: <sip:a@sample.invalid>;tag=test\r\nTo: <sip:b@sample.invalid>\r\ni: unit-1\r\nCSeq: 1 '+method+'\r\nAuthorization: Digest dummy\r\n moredummy\r\nX-Key: dummy\r\nProxy-Authenticate: dummy\r\nContact: <sip:user:dummy@sample.invalid>\r\nContent-Type: application/sdp\r\n\r\nv=0\r\na=ice-pwd:dummy\r\na=crypto:dummy\r\nk=dummy\r\na=rtpmap:0 PCMU/8000\r\n').encode()
for m in ('REGISTER','INVITE','INFO','ACK','BYE','OPTIONS'):
    for status in (None,200,401,403,407,486):
        p=s.sanitize(message(m,status))
        assert p[5]==status and 'dummy' not in p[-1] and 'dummy' not in p[-2]
        assert ('PCMU' in p[-1])==(m in ('INVITE','ACK','OPTIONS'))
def frame(data):
    return f'P rcv tls 10.1.1.2 5061 127.0.0.2 5061 {len(data)}\n'.encode()+data
x.handle(frame(message()))
assert x.events.empty()
x.handle(b'D sample.invalid test unit-1')
assert x.events.get()[1][0]==tid
x.handle(b'D test.invalid test unit-1')
x.handle(frame(message()))
assert x.events.empty()
y=s.Capture(C(),'127.0.0.2')
y.handle(('C zt_'+trunk+' test unit-1').encode())
y.handle(frame(message('REGISTER',401)))
r=y.events.get_nowait()[1]
assert r[0]==tid and r[2]==trunk and r[6]==401
y.handle(frame(message('INVITE',200)))
assert y.events.get_nowait()[1][6]==200
assert not s.sanitize(message()+b'\0')
print('Redaction, attribution, conflict handling, SIP methods and carrier response tests passed')

edge=s.Capture(C(),"127.0.0.2")
def from_pbx(d):
    return f'P rcv udp 127.0.0.2 5070 127.0.0.2 5060 {len(d)}\n'.encode()+d
reg=message('REGISTER').replace(b'@sample.invalid>\r\nContent-Type:',b'@sample.invalid;zt='+trunk.encode()+b'>\r\nContent-Type:')
edge.handle(frame(reg))
assert edge.events.empty()
edge.handle(from_pbx(reg))
assert edge.events.get_nowait()[1][2]==trunk
for before in (True,False):
    test=s.Capture(C(),"127.0.0.2")
    row=(tid,call,None,None,'outbound')
    test.link({'variable_sip_call_id':'unit-1'},row)
    if before:test.service(test.control.get_nowait())
    test.handle(from_pbx(message("INVITE")))
    if not before:test.service(test.control.get_nowait())
    assert any(k=='msg' and entry[0]==tid for k,entry in test.events.queue)
print('Trusted gateway options, untrusted contact exclusion, live leg matching passed')
