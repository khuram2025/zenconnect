import ast,re,asyncio
from pathlib import Path
import sys
src=Path(sys.argv[1])
mod=ast.parse(src.read_text(encoding="utf8"))
compile(mod,'pbx_control.py','exec')
for node in mod.body:
 if isinstance(node,ast.FunctionDef) and node.name in ('tenant_of','as_int','safe_phrase','sip_status','call_signals') or isinstance(node,ast.Assign) and any(isinstance(t,ast.Name) and t.id=="UUID_RE" for t in node.targets):
  exec(compile(ast.Module(body=[node],type_ignores=[]),'test','exec'))
 if isinstance(node,ast.ClassDef) and node.name=="Control":
  node.body=[f for f in node.body if getattr(f,"name","") in ("gateway_error","_register_check","trunk_check")]
  exec(compile(ast.Module(body=[node],type_ignores=[]),'test','exec'))
from uuid import uuid4
t,u,a,tr=[str(uuid4()) for _ in range(4)]
event={"variable_zc_tenant_id":t,"Unique-ID":u,"Call-Direction":"outbound","variable_zc_a_uuid":a,"variable_zc_leg_trunk":tr,"variable_sip_invite_failure_status":"486","variable_sip_invite_failure_phrase":"Busy Here","variable_sip_hangup_disposition":"recv_refuse","variable_hangup_cause_q850":"17"}
data=call_signals(event,{tr:{"tenant_id":t}})
assert len(data)==1 and data[0][1]==a and data[0][6:10]==(486,'Busy Here','recv_refuse',17)
assert not call_signals(event,{tr:{"tenant_id":u}})
assert all(safe_phrase(v) is None for v in ['Authorization header','line\nbreak','sip:someone@example.org','012345678','Bearer string'])
assert not sip_status('701')
async def check():
 ctrl=Control()
 ctrl.gw_wait={}
 ctrl.trunks=lambda:{tr:{"enabled":False,"tenant_id":t}}
 assert (await ctrl.trunk_check(t,{"trunk_id":tr}))["ok"]==False
 class Service:
  async def api(self,s):
   for q in ctrl.gw_wait["test"]:
    q.put_nowait({"State":"TRYING"})
    q.put_nowait({"State":"REGED","Status":"200","Phrase":"OK"})
   return "+OK"
 ctrl.esl=Service()
 r=await ctrl._register_check("test")
 assert r["ok"] and r['code']==200 and not ctrl.gw_wait
 class Rejected:
  async def api(self,s):
   for q in ctrl.gw_wait["test"]:
    q.put_nowait({"State":"FAILED","Status":"403","Phrase":"Forbidden"})
   return "+OK"
 ctrl.esl=Rejected()
 r=await ctrl._register_check("test")
 assert not r["ok"] and r['code']==403 and not ctrl.gw_wait
asyncio.run(check())
print('Signal parser, redaction, tenant binding, disabled trunk, immediate REGISTER success and refusal passed')