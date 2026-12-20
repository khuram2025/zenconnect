import {it, expect} from "vitest";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {AiCallReview, type AiState} from "../../web/src/components/AiCallReview";

const line={id:1,text:"Can you help?",start:15};
const other={id:2,text:"I'll check and call today.",start:20};
const end={id:3,text:"I'll wait for the call.",start:25};
const result={
 summary:"Waiting for a callback",summary_ar:"بانتظار الاتصال",next_step:"Call back",
 strength:"Specific time frame",coaching:"Confirm contact details",
 initial:"unclear",final:"neutral",outcome:"pending",initial_line:line,final_line:end,agent_line:other,
 model:"mock",cost:0.0002,agent:2,omitted:1,at:"2026-12-13T06:00:00Z",
};
const state:AiState={configured:true,attempts:1,revision:"mock",preview:[],ar:result,en:result,
 usage:{spent:0.0002,expires:"2026-12-14T06:00:00Z"}};
function render(ai:AiState){
 return renderToStaticMarkup(createElement(AiCallReview,{ai,path:"/test",refresh:async()=>{},seek:()=>{}}));
}
it("keeps examples out of the current recording, including one-sided calls",()=>{
 const html=render(state);
 expect(html).toContain("Select at least three spoken words");
 const one=render({...state,preview:[{...line,channel:1}]});
 expect(one).toContain("Speech from one side only");
 expect(one).not.toContain(result.summary_ar);
 expect(one).not.toContain(result.coaching);
 expect(html).not.toContain(result.summary_ar);
 expect(html).toContain("Arabic example");
});
it("renders bilingual summary, evidence and agent coaching with playback controls",()=>{
 const html=render({...state,result});
 for(const label of ["Call summary",result.summary,result.summary_ar,"Customer sentiment",line.text,
 "Agent performance",result.coaching,"0:15","0:20","0:25","$0.000200","Agent channel 2"])expect(html).toContain(label);
 expect(html).not.toContain("Analyze recording");
});
it("renders provider text as plain content",()=>{
 const html=render({...state,result:{...result,summary:"<script>test</script>"}});
 expect(html).toContain("&lt;script&gt;");
 expect(html).not.toContain("<script>");
});
