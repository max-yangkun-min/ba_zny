import {lazy,Suspense} from 'react';
import {Routes,Route,NavLink,Navigate,useLocation} from 'react-router-dom';
import {dataClient} from './data-client';
import {logout,isAdmin} from './security';
import './v2.css';
import './workspace/workbench.css';

const Market=lazy(()=>import('./market/Market'));
const ResearchDetail=lazy(()=>import('./research/ResearchDetail'));
const Workbench=lazy(()=>import('./workspace/Workbench'));
const LegacyWorkbench=lazy(()=>import('./v2/Workbench'));
const Creator=lazy(()=>import('./strategies/Creator'));
const Editor=lazy(()=>import('./v2/Editor'));
const Run=lazy(()=>import('./v2/Run'));
const Evaluation=lazy(()=>import('./v2/Evaluation'));

const BacktestDetail=lazy(()=>import('./evaluation/Backtests').then(m=>({default:m.BacktestDetail})));

const Settings=lazy(()=>import('./v2/Settings'));
const Users=lazy(()=>import('./pages/Users'));
const Datasource=lazy(()=>import('./pages/Datasource'));
const menu=[['/','策略工作台','↗'],['/market','市场资料','◇'],['/data','数据能力','◇'],['/settings','配置中心','⚙'],['/users','用户管理','♙']];
export default function App(){const loc=useLocation(),creating=/^\/workspace\/create\/[^/]+\/?$/.test(loc.pathname),researching=/^\/workspace\/research\/[^/]+\/?$/.test(loc.pathname);return <div className={"v2-app trade-app"+(creating?" creation-layout":"")+(researching?" research-layout":"")}><div className="shell"><header className="topbar trade-header"><NavLink className="trade-brand" to="/" aria-label="一路长红首页"><span className="trade-brand-mark">红</span><span>一路长红<small>TRADE ADVISOR</small></span></NavLink><nav className="trade-navigation" aria-label="主导航">{menu.filter(m=>m[0]!=='/users'||isAdmin()).map(([path,label])=><NavLink key={path} end={path==='/'} className={({isActive})=>`nav-button ${isActive||path==='/'&&loc.pathname.startsWith('/workspace/')?'active':''}`} to={path}>{label}</NavLink>)}</nav><div className="top-actions"><NavLink className="text-button" to="/settings">{dataClient.authStore.record?.username}</NavLink><button className="text-button" onClick={logout}>退出</button></div></header><main id="content"><Suspense fallback={<div className="notice blue">正在加载页面…</div>}><Routes><Route path="/" element={<Workbench/>}/><Route path="/archive/workbench" element={<LegacyWorkbench/>}/><Route path="/workspace/create" element={<Creator/>}/><Route path="/workspace/create/:id" element={<Creator/>}/><Route path="/editor" element={<Editor/>}/><Route path="/editor/:id" element={<Editor/>}/><Route path="/runs/:id" element={<Run/>}/><Route path="/workspace/research/:id" element={<ResearchDetail/>}/><Route path="/backtest" element={<Navigate to="/" replace/>}/><Route path="/workspace/backtests/:id" element={<BacktestDetail/>}/><Route path="/archive/backtests" element={<Evaluation/>}/><Route path="/review" element={<Navigate to="/" replace/>}/><Route path="/trades" element={<Navigate to="/" replace/>}/><Route path="/archive/reviews" element={<Evaluation review/>}/><Route path="/push" element={<Navigate to="/" replace/>}/><Route path="/market" element={<Market/>}/><Route path="/data" element={isAdmin()?<Datasource/>:<div className="notice blue">请联系管理员管理数据连接。</div>}/><Route path="/settings" element={<Settings/>}/><Route path="/users" element={isAdmin()?<Users/>:<p role="alert">仅管理员可访问。</p>}/><Route path="*" element={<div className="notice">页面不存在。<NavLink to="/">返回工作台</NavLink></div>}/></Routes></Suspense></main><footer className="footer"><span>一路长红</span><span>北京时间 · Asia/Shanghai</span></footer></div></div>;}
export function isUsageWindowOpen(_date=new Date()){return true;}
