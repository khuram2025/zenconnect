import {test} from "node:test";
import assert from "node:assert/strict";
import {saudiDial as normalize,dialDigits} from "../src/lib/saudi-dial.ts";

const saudiDial = n => normalize(n,"012000001");
test("Unconfigured routes fail closed",()=>{
  assert.equal(normalize("0500000000",""),null);
  assert.equal(normalize("0500000000","invalid"),null);
});

test("KSA national and international contacts produce domestic SIP digits",()=>{
  for (const n of ["0500000000","(050) 000-0000","+966 50 000 0000","00966500000000","966500000000","٠٥٠٠٠٠٠٠٠٠","۰۵۰۰۰۰۰۰۰۰"]) assert.equal(saudiDial(n),"0500000000");
  for (const region of "123467") assert.equal(saudiDial("+9661"+region+"0000000"),"01"+region+"0000000");
  assert.equal(dialDigits("١٠٠٢"),"1002");
});
test("Company numbers, international calls, short codes and private routes stay out of the KSA path",()=>{
  for (const n of ["+966120000010","0120000011","00966120000012","+971500000000","012000001","0150000000","0180000000","05","05test00000000","911","999","112","1001","8099","899990500000000","819966120000012","8001234567","920012345","05000000000","*0500000000"]) assert.equal(saudiDial(n),null,n);
});
