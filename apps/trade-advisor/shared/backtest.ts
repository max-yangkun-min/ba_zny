// Enable historical evaluation only after these requirements are implemented and verified.
export type BacktestCapabilities={available:boolean;message:string;requirements:ReadonlyArray<{id:string;name:string;status:string;description:string}>};
export const BACKTEST_CAPABILITIES:BacktestCapabilities={
  available:false,
  message:'历史回测暂未开放：历史行业成分和当时可用的复权资料尚未核验，完整回测计算流程仍待完成。',
  requirements:[
    {id:'historical_membership',name:'历史行业成分',status:'待核验',description:'需要决策日期对应的行业成分，当前成分不能替代历史范围。'},
    {id:'point_in_time_actions',name:'复权与公司行动',status:'待核验',description:'需要核验决策时点可获得的分红、拆分等资料。'},
    {id:'historical_engine',name:'回测计算与成交处理',status:'待实现与验收',description:'历史决策、停牌与涨跌停处理、组合收益和基准比较尚待完整实现与验收。'},
  ],
} as const;
