import {describe,it,expect} from "vitest";
import {mediaUses} from "../../web/src/components/ivr/RecordingsPanel";
import {blankFlow,type CollectNode} from "../../web/src/lib/ivr-flow";
import {promptAudioUrl} from "../../web/src/lib/ivr";
describe("IVR media library",()=>{
 it("shows each recording only in the language and steps where it is used",()=>{
 const flow=blankFlow("Demo");
 const menu:CollectNode={type:"collect_dtmf",mode:"menu",id:"ivr8001",label:"Reservations",prompt:{audio:{ar:"greeting",en:"greeting"}},retry_prompt:{audio:{en:"retry"}},min_digits:1,max_digits:1,max_attempts:2,timeout_ms:4000,on_failure:"goodbye"};
 flow.nodes.push(menu,{type:"play",id:"another",prompt:{audio:{ar:"greeting"}},next:"goodbye"});
 const map=mediaUses(flow);
 expect(map.get("ar/greeting")).toHaveLength(2);
 expect(map.get("en/greeting")).toEqual(["Reservations · ivr8001"]);
 expect(map.has("ar/retry")).toBe(false);
 expect(map.get("en/retry")?.[0]).toContain("retry prompt");
 });
 it("refreshes playback when a shared recording changes",()=>{
 const p={name:"welcome",language:"ar",sha256:"aaaaaaaaaaaaaaaa"};
 expect(promptAudioUrl("t",p)).toContain("/tenants/t/ivr/prompts/welcome/ar/audio?v=aaaaaaaaaaaa");
 expect(promptAudioUrl("t",p)).not.toBe(promptAudioUrl("t",{...p,sha256:"bbbbb"}));
 });
});