"""Local edge diagnostics. Raw input stays in process memory until sanitization."""
import re, socket, time, threading, queue, logging, os, datetime
from collections import OrderedDict, deque

log=logging.getLogger("siptrace")
ID=re.compile(r"[0-9a-zA-Z_.!%*+~'@:=/$&?#^|{}()-]{1,256}")
TAG=re.compile(r"[a-zA-Z0-9_+.!%~*-]{1,160}")
ALLOWED=set("""via v from f to t contact m call-id i cseq max-forwards expires min-expires
allow supported k require proxy-require unsupported allow-events u user-agent server
accept accept-language accept-encoding content-type c content-length l content-disposition
content-encoding e rseq rack session-expires x min-se retry-after reason warning route
record-route path service-route p-asserted-identity p-preferred-identity remote-party-id
diversion history-info referred-by b refer-to r replaces join privacy date timestamp
subscription-state event o alert-info p-called-party-id p-asserted-service organization
priority mime-version accept-contact request-disposition reject-contact flow-timer
x-zen-trunk x-zen-diversion""".split())
METHODS=set("REGISTER INVITE CANCEL ACK BYE UPDATE PRACK INFO OPTIONS REFER NOTIFY".split())
SECRET=re.compile(r"(?i)(?:\b(?:basic|digest|bearer)\s+\S+|(?:token|secret|auth|key|passwd|password|pwd|nonce|signature|credential|api-key|response|pn-prid|pn-param|pn-purr|pin|postd|dtmf)\s*[=:]|(?:^|\s)inline:|%3[ad]|eyJ[A-Za-z0-9_-]{10,}\.)")
def scrub(v):
    v=re.sub(r"(?i)(sips?:[^@;:<> \t]+):[^>@; \t]+@",r"\1:[hidden]@",v)
    return "[redacted]" if SECRET.search(v) else v

def sanitize(data):
    if len(data)>30000 or b'\0' in data: return
    src=data.decode('utf8','replace').replace('\r\n','\n')
    if re.search(r'[\x00-\x08\x0b-\x1f\x7f]',src):return
    head,_,body=src.partition('\n\n')
    lines=head.splitlines()
    if not lines or len(lines)>300:return
    start=lines.pop(0)
    res=re.fullmatch(r'SIP/2\.0 ([1-6]\d\d)(?: .*)?',start)
    req=re.fullmatch(r'([A-Z]+) [^ ]+ SIP/2\.0',start)
    if not (res or req):return
    status=int(res[1]) if res else None
    line=scrub(start)
    if line=='[redacted]':line=(f'SIP/2.0 {status} [redacted]' if status else req[1]+' [redacted] SIP/2.0')
    clean=[line]
    hdr={}
    # Do not unfold arbitrary authentication data into a later safe header.
    for raw in lines:
        if raw.startswith((' ','\t')):
            clean.append(' [continuation redacted]')
            continue
        name,sep,value=raw.partition(':')
        k=name.strip().lower()
        if not sep or not re.fullmatch('[a-z0-9.-]{1,80}',k):
            clean.append('[redacted header]')
            continue
        key={'f':'from','t':'to','i':'call-id','c':'content-type'}.get(k,k)
        if key in ('call-id','cseq','from','to','content-type') and key in hdr:return
        hdr[key]=value.strip()
        clean.append(name+':'+(scrub(value) if k in ALLOWED else ' [redacted]'))
    cid=hdr.get('call-id','')
    seq=re.fullmatch(r'(\d{1,12})\s+([A-Z]+)',hdr.get('cseq',''))
    if not ID.fullmatch(cid) or scrub(cid)!=cid or not seq or seq[2] not in METHODS or (req and req[1]!=seq[2]):return
    def tag(k):
        hit=re.search(r'(?i);\s*tag\s*=\s*([^;\s,>]+)',hdr.get(k,'').split('>')[-1])
        return hit[1] if hit and TAG.fullmatch(hit[1]) else ''
    clean.append('')
    if body:
        if hdr.get('content-type','').split(';')[0].strip().lower()=='application/sdp' and seq[2] in ('INVITE','ACK','UPDATE','PRACK','OPTIONS'):
            for row in body.splitlines():
                if re.match(r'^(?:[votcmb]=|s=-$|a=(?:(?:rtpmap|fmtp|rtcp|rtcp-fb|ptime|maxptime|mid|group|extmap|candidate|setup|fingerprint|ice-options|ssrc|msid|rtcp-mux|rtcp-rsize|sendrecv|inactive|sendonly|recvonly|end-of-candidates|bundle-only|direction)(?::|$)))',row,re.I):
                    clean.append(scrub(row))
                else:clean.append(row.split(':',1)[0]+': [redacted]' if re.match(r'^a=[a-zA-Z0-9_-]+:',row) else '[redacted]')
        else:clean.append('[body redacted]')
    text='\r\n'.join(clean)+'\r\n'
    if len(text.encode())>64000:return
    return cid,tag('from'),tag('to'),seq[1],seq[2],status,line[:512],text

class Capture:
    def __init__(self,ctl,ip):
        self.ctl=ctl
        self.ip=ip
        self.fs_port=int(os.getenv('FS_PORT','5070'))
        self.pending=deque(maxlen=384)
        self.bindings=OrderedDict()
        self.control=queue.Queue(512)
        self.events=queue.Queue(1500)
        self.dropped=0
        self.early=OrderedDict()

    def start(self):
        for task in (self.writer,self.reader):
            threading.Thread(target=task,daemon=True).start()

    def link(self,e,row):
        cid=e.get('variable_sip_call_id') or ''
        if not ID.fullmatch(cid) or scrub(cid)!=cid:return
        try:self.control.put_nowait(('leg',cid,row[0],row[1],row[3],row[4]))
        except queue.Full:self.dropped+=1

    def probe(self,trunk,proto,direction,src,dst,data):
        try:self.control.put_nowait(('probe',trunk,proto,direction,src,dst,data))
        except queue.Full:self.dropped+=1

    def emit(self,entry):
        try:self.events.put_nowait(entry)
        except queue.Full:self.dropped+=1

    def resolve(self,trunk):
        tr=self.ctl.trunks().get(trunk)
        return tr.get("tenant_id") if tr else None

    def assign(self,cid,tag,tid,trunk=None):
        if not tid or not ID.fullmatch(cid) or not TAG.fullmatch(tag):return
        now=time.monotonic()
        key=(cid,tag)
        old=self.bindings.get(key)
        if old and old[0]!=tid:
            self.bindings[key]=(None,None,now)
            return
        self.bindings[key]=(tid,trunk or (old[1] if old else None),now)
        self.bindings.move_to_end(key)
        while len(self.bindings)>10000:self.bindings.popitem(last=False)
        for event in list(self.pending):
            if event[1][0]==cid and tag in event[1][1:3]:
                self.pending.remove(event)
                self.deliver(event)

    def deliver(self,event):
        ts,(cid,ft,tt,seq,method,status,line,body),direction,proto,src,dst,hop=event
        owners={self.bindings[(cid,t)][:2] for t in (ft,tt) if (cid,t) in self.bindings}
        if not owners:
            self.pending.append(event)
            return
        if len(owners)!=1:return
        tid,trunk=owners.pop()
        if not tid:return
        self.emit(('msg',(tid,ts,trunk,cid,seq,method,status,direction,proto,src,dst,hop,line,body)))

    def observe(self,data,dir_,proto,src,dst,hop,bind=None):
        p=sanitize(data)
        if not p:return
        if bind:self.assign(p[0],p[1],self.resolve(bind),bind)
        self.deliver((datetime.datetime.now(datetime.timezone.utc),p,dir_,proto,src,dst,hop))

    def handle(self,packet):
        head,_,data=packet.partition(b'\n')
        arg=head.decode('ascii').split()
        if len(arg)==4 and arg[0] in ('D','C'):
            kind,owner,tag,cid=arg
            if kind=='D':
                tid=next((k for k,d in self.ctl.tenants.items() if d.lower()==owner.lower()),None)
                if not tid:tid=self.ctl.tenant_of_domain(owner.lower())
                self.assign(cid,tag,tid)
            else:
                key=owner.partition('|')[0].split(':')[-1].removeprefix('zt_')
                self.assign(cid,tag,self.resolve(key),key)
            return
        if len(arg)!=8 or arg[0]!='P' or int(arg[7])!=len(data):return
        _,tag,proto,si,sp,di,dp,_=arg
        if tag not in ('snd','rcv'):return
        pbx=(si==self.ip and sp==str(self.fs_port)) or (di==self.ip and dp==str(self.fs_port))
        hop='pbx' if pbx else 'peer'
        if tag=='rcv' and si==self.ip and sp==str(self.fs_port) and data.startswith((b'INVITE ',b'REGISTER ',b'OPTIONS ')):
            # Trust gateway metadata only on requests from the appliance PBX socket.
            part=sanitize(data)
            if part:
                head=data.partition(b'\r\n\r\n')[0]
                contact=re.search(rb'(?im)^(?:contact|m)[ \t]*:[^\r\n]*?;(?:zt=|gw=zt_)([a-f0-9-]{36})\b',head)
                if contact:
                    trunk=contact[1].decode('ascii')
                    self.assign(part[0],part[1],self.resolve(trunk),trunk)
                elif part[0] in self.early:
                    tid,trunk,deadline=self.early.pop(part[0])
                    if time.monotonic()<deadline:self.assign(part[0],part[1],tid,trunk)
        self.observe(data,'sent' if tag=='snd' else 'received',proto.upper(),si+':'+sp,di+':'+dp,hop)

    def service(self,item):
        if item[0]=='probe':
            _,trunk,proto,dir_,src,dst,data=item
            self.observe(data,dir_,proto,src,dst,'probe',trunk)
        else:
            _,cid,tid,call,trunk,leg=item
            # Only a PBX channel event can associate the outbound phone leg.
            if leg=='outbound':
                self.early[cid]=(tid,trunk,time.monotonic()+20)
                self.early.move_to_end(cid)
                while len(self.early)>256:self.early.popitem(last=False)
            for event in list(self.pending):
                if leg=='outbound' and event[1][0]==cid and event[6]=='pbx' and event[2]=='received' and event[1][4]=='INVITE' and event[1][5] is None:
                    self.assign(cid,event[1][1],tid,trunk)
            self.emit(('leg',(tid,call,cid)))

    def reader(self):
        with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as sock:
            sock.bind(('127.0.0.1',15957))
            sock.settimeout(.15)
            last=0
            while True:
                try:
                    now=time.monotonic()
                    if now-last>15:
                        while self.pending and (datetime.datetime.now(datetime.timezone.utc)-self.pending[0][0]).total_seconds()>600:self.pending.popleft()
                        while self.bindings and next(iter(self.bindings.values()))[2]<now-21600:self.bindings.popitem(last=False)
                        last=now
                    while not self.control.empty():self.service(self.control.get_nowait())
                    packet,peer=sock.recvfrom(33000)
                    if peer==(self.ip,5060):self.handle(packet)
                except socket.timeout:continue
                except Exception:self.dropped+=1

    def writer(self):
        import psycopg
        conn=None
        last=0
        while True:
            try:
                if not conn or conn.closed:
                    conn=psycopg.connect(connect_timeout=4,autocommit=True,application_name='zc_trace')
                if time.monotonic()-last>300 or last==0:
                    for tbl in ('zc_sip_trace','zc_sip_leg'):
                        conn.execute("DELETE FROM "+tbl+" WHERE at<now()-interval '24 hours'")
                    if self.dropped:log.warning("SIP diagnostic events skipped: %s",self.dropped)
                    last=time.monotonic()
                batch=[self.events.get(timeout=1)]
                while len(batch)<80 and not self.events.empty():batch.append(self.events.get_nowait())
                with conn.cursor() as cur:
                    for kind,sql in (
                        ('msg','INSERT INTO zc_sip_trace(tenant_id,at,trunk_id,cid,seq,method,status,direction,transport,src,dst,hop,line,message) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)'),
                        ('leg','INSERT INTO zc_sip_leg(tenant_id,call_uuid,cid) VALUES (%s,%s,%s) ON CONFLICT DO NOTHING')):
                        rows=[row for k,row in batch if k==kind]
                        if rows:cur.executemany(sql,rows)
            except queue.Empty:continue
            except Exception as exc:
                log.warning("Trace database error (%s)",type(exc).__name__)
                if conn:conn.close()
                time.sleep(3)
