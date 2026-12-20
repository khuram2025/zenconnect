/** Return only the domestic Saudi number accepted by the authenticated DS bridge. */
export function dialDigits(value:string){
  return value.replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660))
    .replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0)).replace(/[\s()-]/g,"");
}

export function saudiDial(value:string, companyPrefix:string){
  // Reject unconfigured routes and reserve the three shared trunk numbers.
  if(!/^01[123467]\d{6}$/.test(companyPrefix))return null;
  const domestic=dialDigits(value).replace(/^(?:\+966|00966|966)(?=\d{9}$)/,"0");
  if(!/^0(?:5\d{8}|1[123467]\d{7})$/.test(domestic)||(domestic.startsWith(companyPrefix) && "012".includes(domestic.slice(-1))))return null;
  return domestic;
}
