/** Decorative audio ribbon. No call, recording or microphone input. */
export function VoiceArtwork(){
  return <svg className="zc-art" viewBox="0 0 800 390" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="spectrum"><stop stopColor="#466cff"/><stop offset=".37" stopColor="#59eaf5"/><stop offset=".73" stopColor="#7787ff"/><stop offset="1" stopColor="#b89cff"/></linearGradient>
      <radialGradient id="aura"><stop stopColor="#3177ff" stopOpacity=".68"/><stop offset="1" stopColor="#2242e6" stopOpacity="0"/></radialGradient>
      <linearGradient id="glass" x2=".7" y2="1"><stop stopColor="#4285f2"/><stop offset="1" stopColor="#112c79"/></linearGradient>
    </defs>
    <ellipse cx="402" cy="190" rx="340" ry="192" fill="url(#aura)"/>
    <g stroke="url(#spectrum)">
      {Array.from({length:45},(_,i)=>{
        const f=i/44;
        return <path key={i} strokeOpacity={.25+.44*f} strokeWidth={i===44?2:.8}
          d={`M-30 ${260-f*94} C140 ${-180+f*420} 198 ${450-f*360} 390 ${189+26*f} S615 ${-156+f*708} 835 ${192-f*40}`}/>
      })}
    </g>
    {[104,138,176].map((r,i)=><circle key={r} cx="400" cy="195" r={r} stroke="#b4eaff" strokeOpacity={.29-.08*i}/>)}
    <circle cx="400" cy="195" r="82" fill="url(#glass)" stroke="#9be8ff" strokeOpacity=".8"/>
    <circle cx="400" cy="195" r="76" stroke="white" strokeOpacity=".13"/>
    {[12,29,51,34,75,46,23,42,15].map((h,i)=><path key={i} stroke={i<3?"#86f6ff":"white"} strokeWidth="6.5" strokeLinecap="round" d={`M${352+12*i} ${195-h/2}v${h}`}/>)}
    {[[317,85],[541,300],[484,134],[228,158],[596,101],[145,254]].map(([x,y],i)=><g key={i} fill={i%2?"#96abff":"#67fafa"}><circle cx={x} cy={y} r="11" opacity=".13"/><circle cx={x} cy={y} r="4"/></g>)}
  </svg>
}
