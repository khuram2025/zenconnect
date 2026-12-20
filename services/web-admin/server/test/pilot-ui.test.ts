import {it,expect,describe,vi,afterEach} from "vitest";
import {readJson, api, setUnauthorizedHandler} from "../../web/src/lib/api";
import {agentLabel,queueCount,advance, displayQueue,sampleCalls, type Step} from "../../web/src/lib/pilot";

describe("gateway responses",()=>{
 afterEach(()=>{vi.unstubAllGlobals();setUnauthorizedHandler(()=>{});});
 it("translates the observed HTML phone restriction",async()=>{
  await expect(readJson(new Response("<html>denied</html>",{status:403}),"/tenants/test/agent/sip")).rejects.toMatchObject({code:"gateway_restricted",status:403,message:expect.stringContaining("Browser calling")});
 });
 it("handles invalid JSON and rate limits without showing HTML",async()=>{
  for (const code of [200,429,502]) await expect(readJson(new Response("<html>error</html>",{status:code}),"/foo")).rejects.toMatchObject({status:code,code:code===429?"rate_limited":"invalid_response"});
 });
 it("clears expired sessions even on non-JSON errors",async()=>{
  const handler=vi.fn();setUnauthorizedHandler(handler);
  vi.stubGlobal("fetch",async()=>new Response("Access denied",{status:401}));
  await expect(api("/auth/me")).rejects.toMatchObject({status:401});expect(handler).toHaveBeenCalledOnce();
 });
 it("preserves structured application errors",async()=>{
  vi.stubGlobal("fetch",async()=>new Response(JSON.stringify({code:"forbidden",detail:"Access denied"}),{status:403}));
  await expect(api("/example")).rejects.toMatchObject({code:"forbidden",message:"Access denied"});
 });
});
describe("pilot examples",()=>{
 it("formats raw ACD state and queue labels",()=>{
   expect(agentLabel("logged_out")).toBe("Logged out");
   expect(agentLabel("wrap_up")).toBe("Wrap up");
   expect(queueCount(1)).toBe("1 queue");
   expect(queueCount(0)).toBe("0 queues");
 });
 it("matches the seeded QA-DS counts and talk duration",()=>{
  expect(sampleCalls).toHaveLength(12);
  expect(sampleCalls.filter(x=>x.result==="Missed")).toHaveLength(3);
  expect(sampleCalls.filter(x=>x.seconds)).toHaveLength(8);
  expect(sampleCalls.reduce((s,r)=>s+r.seconds,0)).toBe(837);
  expect(displayQueue("Arabic_Customer_Service")).toBe("Arabic Customer Service");
 });
 it("keeps transfer, overflow and wrap paths separate",()=>{
  const follow=(xs:Step[])=>xs.reduce<Step>(advance,"ready");
  expect(follow(["ringing","connected","held","connected","transfer","wrap","done"])).toBe("done");
  expect(follow(["ringing","overflow","connected"])).toBe("overflow");
  expect(follow(["transfer","wrap"])).toBe("ready");
 });
});
