import {chromium} from "playwright";
import {resolve} from "node:path";
import assert from "node:assert/strict";
const browser=await chromium.launch({executablePath:chromium.executablePath(),headless:true});
try{
const page=await browser.newPage({viewport:{width:1350,height:890},serviceWorkers:'block'});
page.setDefaultTimeout(12000);
const errors=[];
page.on("pageerror",e=>{errors.push(e.message);console.log('Page error',e.message)});
const id=crypto.randomUUID(),tid=crypto.randomUUID();
const me={user:{id,tenant_id:tid,extension:'2101',roles:['tenant_admin','agent'],display_name:"Testing Admin",email:'qa@example.invalid',recording_playback_allowed:true},tenants:[{id:tid,name:"Example team",slug:'qa',sip_domain:'example.test'}],site:{deployment:"appliance",company_id:tid,setup_needed:false}};
const person={...me.user,revision:1,role_id:null,playback:true,controls:false,deletion:false};
const data={profiles:[],people:[person,{...person,id:crypto.randomUUID(),display_name:"Quality Tester",extension:'2004',roles:['agent'],playback:false}],capabilities:[{key:'qa',label:'Review calls',roles:['quality']}]};
await page.route('**/*',async r=>{
 const req=r.request(),path=new URL(req.url()).pathname;
 if(path==='/api/v1/auth/session')return r.fulfill({json:me});
 if(path.endsWith('/company-roles')){
  if(req.method()==='POST'){
   const p={...req.postDataJSON(),id:crypto.randomUUID(),revision:1};
   data.profiles.push(p);return r.fulfill({status:201,json:p});
  }
  return r.fulfill({json:data});
 }
 if(path.includes('company-roles/users/') && req.method()==='PUT'){
    const a=req.postDataJSON();assert.equal(a.role_id,data.profiles[0].id);
    Object.assign(data.people[1],{role_id:a.role_id,roles:['quality'],playback:true});
    return r.fulfill({json:{saved:true}});
 }
 if(path==='/users/roles')return r.fulfill({path:resolve('dist/web/index.html')});
 if(path.startsWith('/assets/'))return r.fulfill({path:resolve('dist/web'+path)});
 return r.fulfill({json:{items:[],services:[]}});
});
await page.goto("https://example.test/users/roles");
const click=name=>page.getByRole("button",{name,exact:true}).last().click();
await page.getByText('User access',{exact:true}).waitFor();
await click("Create role");
await page.getByPlaceholder("e.g. Quality team").fill("Call reviewers");
await page.getByRole("checkbox",{name:/^Agent/}).uncheck();
await page.getByRole("checkbox",{name:/^Quality reviewer/}).check();
await page.getByRole("checkbox",{name:/Playback, transcripts/}).check();
assert(await page.getByRole("checkbox",{name:/Delete recordings/}).isDisabled());
await click("Review changes");
await click("Create role");
await page.getByText("Call reviewers",{exact:true}).first().waitFor({state:'attached'});
await page.getByLabel("Find user").fill('2004');
await page.getByRole('button',{name:/Manage access for Quality/}).click();
await page.getByRole('dialog').getByRole('combobox').selectOption({label:'Call reviewers'});
await click('Review changes');
await click('Save access');
await page.getByText("1 member",{exact:true}).waitFor();
await page.getByLabel("Find user").fill('');

await page.setViewportSize({width:390,height:844});
await page.goto("https://example.test/users/roles?user="+id);
await page.getByRole("dialog").waitFor();
assert(await page.getByRole("checkbox",{name:/^Admin/}).isDisabled());
assert(await page.getByRole("checkbox",{name:/^Playback/}).isChecked());
assert(!await page.getByRole("checkbox",{name:/Delete recordings/}).isChecked());

await click('Cancel');
await page.getByRole("dialog").waitFor({state:'hidden'});
assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
assert.deepEqual(errors,[]);
console.log('Desktop and mobile role creation, assignment, permissions and user deep link passed');
}finally{await browser.close()}
