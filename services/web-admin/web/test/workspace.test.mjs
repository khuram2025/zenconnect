import {test} from "node:test";
import assert from "node:assert/strict";
import {localDays,activity,sortRows,outcomes} from "../src/lib/workspaceData.ts";

test("seven local dates roll over year boundaries",()=>{
 const dates=localDays(new Date(2027,0,2,15));
 assert.equal(dates.length,7);
 assert.equal(dates[0].getDate(),27);
 assert.equal(dates[0].getFullYear(),2026);
 assert.ok(dates.every(d=>d.getHours()===0));
});

test("midnight belongs to the new day and the chart keeps quiet days",()=>{
 const dates=localDays(new Date(2026,11,13,15));
 const row=(ms,direction,status)=>({started_at:new Date(ms).toISOString(),direction,status});
 const data=activity(dates,[
  row(+dates[0]-1,"incoming","answered"),row(+dates[6]-1,"outgoing","no_answer"),
  row(+dates[6],"incoming","missed"),row(+dates[6]+1000,"incoming","answered_elsewhere")]);
 assert.deepEqual(data.map(d=>d.calls.length),[0,0,0,0,0,1,2]);
 assert.deepEqual([data[6].missed,data[6].incoming,data[5].outgoing],[1,2,1]);
});

test("sort by counts with missing figures last without changing the source",()=>{
 const data=[{val:2},{val:null},{val:12},{val:0}];
 assert.deepEqual(sortRows(data,"val",true).map(x=>x.val),[12,2,0,null]);
 assert.deepEqual(sortRows(data,"val",false).map(x=>x.val),[0,2,12,null]);
 assert.equal(data[0].val,2);
});

test("outcomes distinguish contacts outside answered or abandoned",()=>{
 const data=outcomes([{queue:"Arabic_Service",offered:6,answered:2,abandoned:3},
 {queue:"English",offered:0,answered:0,abandoned:0},{queue:"No data",offered:2}]);
 assert.deepEqual(data.map(d=>[d.name,d.other]),[["Arabic Service",1],["English",0]]);
});
