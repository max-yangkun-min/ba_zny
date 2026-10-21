export function chartBounds(values:number[],includeZero:boolean){
  if(!values.length)return null;
  const min=values.reduce((a,b)=>Math.min(a,b),values[0]),max=values.reduce((a,b)=>Math.max(a,b),values[0]);
  if(min===0&&max===0)return {low:0,high:1,range:1};
  const padding=Math.max((max-min)*0.1,Math.max(Math.abs(max),Math.abs(min))*0.001,0.0001);
  const low=includeZero?Math.min(0,min):min-padding,high=includeZero?Math.max(0,max):max+padding;
  return {low,high,range:high-low||1};
}
