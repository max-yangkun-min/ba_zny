export type ActualTrade={code:string;executedAt:string;side:'buy'|'sell';quantity:number;price:number;fee:number;externalId?:string};
export type TradePreview={id:string;trades:ActualTrade[];duplicates:number;expires:string;limitations:string[]};
export type TradeLedger={trades:(ActualTrade&{id:string})[];positions:{code:string;quantity:number;cost:number;averageCost:number;realizedPnl:number}[];fees:number;realizedPnl:number;netCashFlow:number;limitations:string[]};
