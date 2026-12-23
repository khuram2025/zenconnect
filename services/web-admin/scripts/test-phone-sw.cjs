// node --test scripts/test-phone-sw.cjs (run from services/web-admin)
// The worker runs with a simulated clock and a notification tray. No network or real push.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const path = require("node:path");
const source = readFileSync(path.resolve("web/public/phone/app/sw.js"), "utf8");
const tag = "zc-incoming";
const call = (until=30000,source="queue") => ({kind:"call",until,source});
function lab({visible=false, previous, live, previousRecent=false}={}) {
  const events = {}, shown = [], timers = [], tray = new Map(), messages = [], requests = [];
  let now = 0, opens = 0, focused = 0, handled = 0;
  const scope="https://example.invalid/phone/app/";
  const client={url:scope,visibilityState:"visible",postMessage:m=>messages.push(m),focus:()=>{focused++;}};
  function show(title,options){
    const next={title,...options,close(){if(tray.get(this.tag)===this)tray.delete(this.tag)}};
    tray.set(options.tag,next);
    return next;
  }
  if(previous)show(previousRecent?"Recent call":"Incoming call",{tag,data:{until:previous}});
  const self={
    addEventListener:(key,fn)=>{events[key]=fn},
    registration:{
      scope,
      getNotifications:async ({tag})=>tray.has(tag)?[tray.get(tag)]:[],
      showNotification:async (title,options)=>{shown.push(show(title,options));}
    },
    clients:{matchAll:async()=>visible?[client]:[],openWindow:url=>{assert.equal(url,scope);opens++}}
  };
  const fetch=async (url,options)=>{
    assert.equal(url,"/api/v1/phone-app/push");
    assert.equal(options.cache,"no-store");
    requests.push(now);
    const value=typeof live==="function"?await live(now):live;
    if(value==="unavailable")throw new Error("network unavailable");
    if(value==="unauthorized")return {status:401,ok:false};
    return {ok:true,status:200,json:async()=>({offer:value??null})};
  };
  runInNewContext(source,{self,fetch,AbortSignal:{timeout:()=>({})},Date:{now:()=>now},
    setTimeout(fn,ms){assert(ms>=0 && timers.length<100);timers.push(ms);now+=ms;queueMicrotask(fn);}});
  async function emit(event,payload){
    const jobs=[];
    events[event]({...payload,waitUntil:job=>jobs.push(job)});
    await Promise.all(jobs);
  }
  // Browsers take the permission away from an app that gets a push and shows nothing.
  async function push(data){
    await emit("push",{data:{json:()=>data}});
    if(data.kind==="test" || data.kind==="call" && Number.isFinite(data.until)) handled++;
    assert(shown.length>=handled,"every push shows a notice");
  }
  const rang=()=>shown.filter(n=>!n.silent).map(n=>n.title);
  return {shown,tray,timers,requests,messages,push,rang,
    click:notification=>emit("notificationclick",{notification}),get now(){return now},
    get opens(){return opens},get focused(){return focused}};
}
test("fresh call rings, hides caller details, closes when picked up elsewhere",async()=>{
  const a=lab({live:t=>t?null:{...call(),attempt:"private-attempt",name:"private-name"}});
  await a.push(call());
  assert.equal(a.shown[0].title,"Queue call");
  assert.equal(a.shown[0].silent,false);
  assert(a.shown[0].vibrate.length>0);
  assert(!JSON.stringify(a.shown[0]).includes("private-"));
  assert.equal(a.tray.size,0);
});
test("visible phone uses its own ringer",async()=>{
  const a=lab({visible:true,live:t=>t?null:call()});
  await a.push(call());
  assert.equal(a.shown[0].silent,true);
  assert(!a.shown[0].vibrate);
  assert(a.messages.includes("phone-offer"));
});
test("duplicate of the same offer stays quiet",async()=>{
  const a=lab({previous:30000,live:t=>t?null:call()});
  await a.push(call());
  assert.equal(a.shown[0].silent,true);
  assert(!a.shown[0].vibrate);
  assert(!a.shown[0].renotify);
});
test("an old recent-call notice cannot mute a new call",async()=>{
  const a=lab({previous:-1000,previousRecent:true,live:t=>t?null:call()});
  await a.push(call());
  assert.equal(a.shown[0].silent,false);
  assert.equal(a.shown[0].renotify,true);
  assert(a.shown[0].vibrate.length);
});
test("a different offer arriving before cleanup rings",async()=>{
  const a=lab({previous:27000,live:t=>t?null:call()});
  await a.push(call());
  assert.equal(a.shown[0].silent,false);
  assert.equal(a.shown[0].renotify,true);
});
test("late push cannot replace a current offer with a stale notice",async()=>{
  const a=lab({previous:24000,live:t=>t?null:call(24000,"callback")});
  await a.push(call(29000,"queue"));
  assert.equal(a.shown[0].title,"Callback");
  assert.equal(a.shown[0].data.until,24000);
  assert.equal(a.shown[0].silent,true);
});
test("missing and ended offers never ring",async()=>{
  for(const live of [null,"unauthorized",call(-10)]){
    const a=lab({live}); await a.push(call());
    assert.equal(a.shown[0].title,"Recent call");
    assert.equal(a.shown[0].silent,true);
  }
});
for(const until of [30000,60000,120000]){
  test("alert clears by expiry at "+until+" ms even if worker stays alive",async()=>{
    const a=lab({live:t=>t>=until?null:call(until)});
    await a.push(call(until));
    assert.equal(a.tray.size,0);
    assert(a.now>=until && a.now<=until+2200);
    assert(a.requests.length<=35);
  });
}
test("answer after 30 seconds still dismisses the alert",async()=>{
  const a=lab({live:t=>t>=31000?null:call(90000)});
  await a.push(call(90000));
  assert.equal(a.tray.size,0);
  assert(a.now>=31000 && a.now<=36000);
});
test("temporary status outage cannot keep a short ring forever",async()=>{
  const a=lab({live:"unavailable"});await a.push(call(5000));
  assert.equal(a.shown[0].silent,false);
  assert.equal(a.tray.size,0);
});
test("test alert click focuses existing phone or opens app",async()=>{
  for(const visible of [true,false]){
    const a=lab({visible});await a.push({kind:"test"});
    assert.equal(a.shown[0].tag,"zc-test");
    await a.click(a.shown[0]);
    assert.equal(a.tray.size,0);
    assert.equal(a.opens,Number(!visible));assert.equal(a.focused,Number(visible));
  }
});
test("malformed or unrelated push does no work",async()=>{
  const a=lab();await a.push({kind:"call",until:"10"});await a.push({kind:"other"});
  assert.equal(a.shown.length,0);assert.equal(a.requests.length,0);
});

for(const prior of [null,call(30000,"queue")]){
  test("late status for an older "+(prior?"active":"ended")+" call cannot replace a newer alert",async()=>{
    let finishOld;
    let count=0;
    const slow=new Promise(resolve=>{finishOld=resolve});
    const live=call(27000,"callback");
    const a=lab({live:()=>[slow,live,null][count++]});
    const first=a.push(call(30000,"queue"));
    await a.push(live);
    finishOld(prior);
    await first;
    assert.deepEqual(a.rang(),["Callback"]);
    assert(!a.tray.has(tag) || a.tray.get(tag).data.expired); // the newer call was answered meanwhile
  });
}

for(const prior of [null,call(30000,"queue")]){
  test("a late status for an older call leaves the alert that rings as it is"+(prior?"":", also when that one ended"),async()=>{
    let finishOld,finishPoll,started;
    let count=0;
    const slow=new Promise(resolve=>{finishOld=resolve}), poll=new Promise(resolve=>{finishPoll=resolve});
    const polling=new Promise(resolve=>{started=resolve});
    const live=call(27000,"callback");
    const a=lab({live:()=>{count++;if(count===3)started();return [slow,live,poll][count-1];}});
    const first=a.push(call(30000,"queue")), second=a.push(live);
    await polling;
    finishOld(prior);
    await first;
    assert.deepEqual(a.shown.map(n=>[n.title,n.silent]),[["Callback",false],["Callback",true]]);
    assert.equal(a.tray.get(tag).data.until,27000);
    finishPoll(null);
    await second;
    assert.equal(a.tray.size,0); // also the one shown again
  });
}

test("a test push does not invalidate the current call",async()=>{
  let release;
  const first=new Promise(resolve=>{release=resolve});
  const a=lab({live:t=>t?null:first});
  const active=a.push(call());
  await a.push({kind:"test"});
  release(call());
  await active;
  assert.deepEqual(a.shown.map(n=>n.tag),["zc-test",tag]);
});

test("an expired push during an outage leaves the live call and cleanup intact",async()=>{
  let releasePoll, started;
  const polling=new Promise(resolve=>{started=resolve});
  const answer=new Promise(resolve=>{releasePoll=resolve});
  let count=0;
  const live=call(27000,"callback");
  const a=lab({live:()=>{
    if(++count===1) return live;
    if(count===2){started();return answer;}
    return "unavailable";
  }});
  const active=a.push(live);
  await polling;
  await a.push(call(1000,"queue"));
  const title=a.tray.get(tag)?.title;
  releasePoll(null);
  await active;
  assert.equal(title,"Callback");
  assert.equal(a.tray.size,0);
});

test("expired push with no status cannot cancel a pending live result",async()=>{
  let release;
  const pending=new Promise(resolve=>{release=resolve});
  let count=0;
  const live=call(27000,"callback");
  const a=lab({live:()=>[pending,"unavailable",null][count++]});
  const active=a.push(live);
  await a.push(call(-1,"queue"));
  release(live);
  await active;
  assert.deepEqual(a.rang(),["Callback"]);
  assert.equal(a.tray.size,0);
});

test("two concurrent lookups resolving in order ring only for the latest call",async()=>{
  let release;
  const pending=new Promise(resolve=>{release=resolve});
  let count=0;
  const live=call(27000,"callback");
  const a=lab({live:()=>[call(),pending,null][count++]});
  const first=a.push(call());
  const current=a.push(live);
  await new Promise(resolve=>setImmediate(resolve));
  release(live);
  await Promise.all([first,current]);
  assert.deepEqual(a.rang(),["Callback"]);
  assert(!a.tray.has(tag) || a.tray.get(tag).data.expired);
});
