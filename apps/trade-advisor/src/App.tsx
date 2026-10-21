import {lazy,Suspense} from 'react';
import {Routes,Route,NavLink,Navigate,useLocation} from 'react-router-dom';
import {dataClient} from './data-client';
import {logout,isAdmin} from './security';
import './v2.css';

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
export default function App(){const loc=useLocation(),title=menu.find(m=>m[0]===loc.pathname)?.[1]||'策略研究';return <div className="v2-app"><aside className="sidebar"><NavLink className="brand" to="/"><span className="brand-mark">b<span>↗</span></span><span>blade<span className="brand-sub">TRADE ADVISOR</span></span></NavLink><div className="workspace"><span className="avatar">{dataClient.authStore.record?.username.slice(0,1)}</span><div><strong>我的策略空间</strong><small>{dataClient.authStore.record?.username} · {isAdmin()?'管理员':'个人工作区'}</small></div><span className="lock">私有</span></div><div className="nav-caption">研究与决策</div><nav aria-label="主导航">{menu.filter(m=>m[0]!=='/users'||isAdmin()).map(([path,label,glyph])=><NavLink key={path} end={path==='/'} className={({isActive})=>`nav-button ${isActive?'active':''}`} to={path}><span>{glyph}</span><span>{label}</span></NavLink>)}</nav><div className="sidebar-note"><span className="mini-star">✦</span><strong>每个结论，都有依据</strong><p>真实数据、独立版本、可追溯的运行记录。</p></div><div className="sidebar-bottom"><div className="sidebar-foot"><span>Blade Agent 驱动</span><span>V2</span></div></div></aside><div className="shell"><header className="topbar"><div className="breadcrumbs">工作空间 <span>/</span><strong>{title}</strong></div><div className="top-actions"><span className="prototype-label">策略研究 · 人工交易</span><NavLink className="text-button" to="/settings">{dataClient.authStore.record?.username}</NavLink><button className="text-button" onClick={logout}>退出</button></div></header><main id="content"><Suspense fallback={<div className="notice blue">正在加载页面…</div>}><Routes><Route path="/" element={<Workbench/>}/><Route path="/archive/workbench" element={<LegacyWorkbench/>}/><Route path="/workspace/create" element={<Creator/>}/><Route path="/workspace/create/:id" element={<Creator/>}/><Route path="/editor" element={<Editor/>}/><Route path="/editor/:id" element={<Editor/>}/><Route path="/runs/:id" element={<Run/>}/><Route path="/workspace/research/:id" element={<ResearchDetail/>}/><Route path="/backtest" element={<Navigate to="/" replace/>}/><Route path="/workspace/backtests/:id" element={<BacktestDetail/>}/><Route path="/archive/backtests" element={<Evaluation/>}/><Route path="/review" element={<Navigate to="/" replace/>}/><Route path="/trades" element={<Navigate to="/" replace/>}/><Route path="/archive/reviews" element={<Evaluation review/>}/><Route path="/push" element={<Navigate to="/" replace/>}/><Route path="/market" element={<Market/>}/><Route path="/data" element={isAdmin()?<Datasource/>:<div className="notice blue">数据授权由管理员管理。运行时只获得当前用户允许访问的能力。</div>}/><Route path="/settings" element={<Settings/>}/><Route path="/users" element={isAdmin()?<Users/>:<p role="alert">仅管理员可访问。</p>}/><Route path="*" element={<div className="notice">页面不存在。<NavLink to="/">返回工作台</NavLink></div>}/></Routes></Suspense></main><footer className="footer"><span>从一个想法，到一套有据可循的策略。</span><span>通达信行情 · 结果标注实际来源与时点 · Asia/Shanghai</span></footer></div></div>;}
export function isUsageWindowOpen(_date=new Date()){return true;}
