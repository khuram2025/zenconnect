import {test} from "node:test";
import assert from "node:assert/strict";
import {baseline,summary,csvCell} from "../src/lib/operations.ts";

const base={day:"2026-12-13",queue:"DS",hr:9,offered:10,answered:5,abandoned:4,short:2,overflowed:1,within_target:4,longest:12};
test("short abandons and overflow have different rate denominators",()=>{
 const d=summary([base]); assert.equal(d.service,57);assert.equal(d.rate,25);
 assert.equal(d.overflow,1); assert.equal(d.peak,9);
});
test("no data never becomes a perfect service level",()=>{
 const d=summary([]);assert.equal(d.service,null);assert.equal(d.peak,null);assert.equal(d.rate,null);
});
test("demand model requires three different active days",()=>{
 const days=["1","2","3","4","5"];
 assert.equal(baseline(days,[base,base]),null);
 const metrics=baseline(days,days.slice(0,3).map(day=>({...base,day})));
 assert.deepEqual(metrics,{n:3,expected:10,peak:9});
});
test("CSV escapes spreadsheet instructions and embedded double quotes",()=>{
 assert.equal(csvCell('=1+2'),'"\'=1+2"');
 assert.equal(csvCell('A "B"'),'"A ""B"""');
 assert.equal(csvCell('  @cmd'),'"\'  @cmd"');
});
