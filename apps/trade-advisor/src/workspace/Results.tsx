import {Button} from '../components/ui/button';
import {Link} from 'react-router-dom';
import type {Research} from '../../shared/research';
import {ArtifactReference} from '../artifacts/Renderer';
import {Modal} from '../v2/components';
import {LoadedDecision} from './DecisionPreview';

export default function ResultDialog({run,onClose,onRepeat}:{run:Research;onClose:()=>void;onRepeat?:()=>void}){
  const decision=run.delivery?.decisionArtifact;
  return <Modal title={run.strategyName+' · 推荐详情'} className="workbench-result-modal" onClose={onClose}>
    <p className="result-conclusion">{run.delivery?.summary}</p>
    {decision&&<LoadedDecision run={run} id={decision.id} revision={decision.revision}/>}
    {run.delivery?.artifacts.filter(a=>a.id!==decision?.id||a.revision!==decision.revision).map(a=><ArtifactReference key={`${a.id}:${a.revision}`} researchId={run.id} id={a.id} revision={a.revision}/>)}
    <div className="workbench-modal-actions"><Button asChild variant="outline"><Link to={'/workspace/research/'+run.id}>查看完整记录</Link></Button>{onRepeat&&<Button onClick={onRepeat}>更新推荐</Button>}</div>
  </Modal>;
}
