import {ApiError} from '../store.js';
type Directory={models:{id:string}[];default?:string;unavailableModelIds?:string[];unavailableProviderIds?:string[]};
/** Resolve a short configured name only to the same model's actual directory ID.
 * An explicit provider ID is never rewritten and ambiguous providers need a choice.
 */
export function resolveModel(directory:Directory,requested:string):string{
  const available=(id:string)=>!directory.unavailableModelIds?.includes(id)&&!directory.unavailableProviderIds?.some(p=>id===p||id.startsWith(p+'::')||id.startsWith(p+'/'));
  const exact=directory.models.find(m=>m.id===requested);
  if(exact){if(!available(exact.id))throw new ApiError('所选模型当前不可用，请重新选择后创建研究',422);return exact.id;}
  if(requested.includes('/')||requested.includes('::'))throw new ApiError('当前授权账号无法使用所选模型',422);
  const matches=directory.models.filter(m=>available(m.id)&&(m.id.endsWith('/'+requested)||m.id.endsWith('::'+requested)));
  if(matches.length===1)return matches[0].id;
  if(matches.length>1)throw new ApiError('同名模型来自多个供应商，请在配置中心选择完整模型 ID',422);
  throw new ApiError('当前授权账号无法使用所选模型',422);
}
