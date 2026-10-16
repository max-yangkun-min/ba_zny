import {Link} from 'react-router-dom';
import {Heading} from './components';

export default function ComingSoon({title}:{title:string}){
  return <><Heading title={title} sub="功能正在准备中。"/><section className="panel coming-soon" aria-labelledby="coming-soon-title">
    <div className="coming-soon-icon" aria-hidden="true"><svg viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="17" stroke="currentColor" strokeWidth="2"/><path d="M24 14v11l7 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg></div>
    <span className="coming-soon-label">{title}</span><h2 id="coming-soon-title">敬请期待</h2><p>我们正在完善这项功能，准备就绪后将开放使用。</p><Link className="button primary" to="/">返回策略工作台</Link>
  </section></>;
}
