import {describe,it,expect} from "vitest";
import {selectRecords, summarizeRecords, queueTotals} from "../../web/src/lib/insights";
import {isAdminPath, userHome} from "../../web/src/lib/view";
import {rememberTenants} from "../../web/src/lib/session";
import type {Cdr,Me} from "../../web/src/lib/types";

describe("workspace links",()=>{
 it("keeps reporting and recordings in the workspace, settings separate",()=>{
   for (const prefix of ["/","/ds/","/t/id/"]) {
     for(const p of ["calls?view=recordings","analytics","quality","meet","reports","phone?tab=home","wallboard","campaigns","team/channel"])expect(isAdminPath(prefix+p)).toBe(false);
     for(const p of ["users/id","recording","dial-codes","ai","queues","ivr/id"])expect(isAdminPath(prefix+p)).toBe(true);
   }
 });
 it("opens the right landing page in an appliance",()=>{
   const me={user:{roles:["supervisor"]},tenants:[{id:"id",slug:"pilot"}],site:{deployment:"appliance",company_id:"id"}} as Me;
   rememberTenants(me);
   try{
     expect(userHome(me,"id")).toBe("/wallboard");
     me.user.roles=["agent"];expect(userHome(me,"id")).toBe("/agent");
     me.user.extension="1001";expect(userHome(me,"id")).toBe("/phone?tab=home");
     me.user.extension=null;
     me.user.roles=["tenant_admin"];expect(userHome(me,"id")).toBe("/phone");
   }finally{rememberTenants(null)}
 });
});
describe("call insights",()=>{
 const calls=[
   {start_stamp:"2026-12-01T00:00:00",answer_stamp:"2026-12-01T00:00:04",billsec:10,recorded:true,route_tag:"DS",answered:true,menu_only:false,talk_seconds:10},
   {start_stamp:"2026-12-01T23:59:59.999",answer_stamp:null,billsec:0,recorded:false,route_tag:null,answered:false,menu_only:false,talk_seconds:0},
   {start_stamp:"2026-12-02T00:00:00",answer_stamp:"2026-12-02T00:00:04",billsec:20,recorded:false,route_tag:"DS",answered:true,menu_only:false,talk_seconds:20}
 ] as Cdr[];
 it("limits calls to both inclusive local date boundaries",()=>{
   expect(selectRecords(calls,"all","2026-12-01","2026-12-01","")).toEqual(calls.slice(0,2));
   expect(selectRecords(calls,"all","2026-12-02","2026-12-01","")).toEqual([]);
 });
 it("combines route, recording, answer and date criteria",()=>{
   expect(selectRecords(calls,"recordings","","","DS")).toEqual([calls[0]]);
   expect(selectRecords(calls,"unanswered","","","Direct")).toEqual([calls[1]]);
   expect(selectRecords(calls,"answered","2026-12-02","","DS")).toEqual([calls[2]]);
 });
 it("averages only answered calls and leaves missing rates blank",()=>{
   expect(summarizeRecords(calls)).toEqual({total:3,answered:2,menu_only:0,rate:67,seconds:30,average:15,recorded:1});
   expect(summarizeRecords([])).toMatchObject({rate:null,average:null});
 });
 it("weights queue metrics by completed calls and excludes waiting calls",()=>{
   expect(queueTotals([{offered:4,waiting:1,answered:2,abandoned:1,handle_seconds:60},{offered:1,waiting:0,answered:1,abandoned:0,handle_seconds:60}] as Parameters<typeof queueTotals>[0])).toMatchObject({rate:75,aht:40,waiting:1});
   expect(queueTotals([])).toMatchObject({rate:null,aht:null});
 });
});
