import {ResearchProgress} from '../research/Progress';
import '../research/progress.css';
export function CreationProcess({id}:{id:string;active:boolean}){
 return <ResearchProgress id={id} compact disclosure/>;
}
