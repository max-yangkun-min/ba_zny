export function ConfirmationWebhookDialog({ label, onClose }: { workbenchId: string; pointId: string; label: string; onClose: () => void }) {
  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal start-hook-modal" onClick={event => event.stopPropagation()}>
        <div className="modal-hd"><div><h2>{label}</h2><p>确认页按任务生成</p></div><button className="close" onClick={onClose}>×</button></div>
        <div className="start-hook-body">
          <p>这个确认点没有工作台级确认链接。每个任务进入这个确认点后，会生成只属于该任务的确认页。</p>
          <p className="int-note">请到流程看板打开具体任务，在右侧确认卡片上分享。</p>
        </div>
        <div className="modal-ft"><span>任务级确认</span><div><button className="btn pri" onClick={onClose}>知道了</button></div></div>
      </div>
    </div>
  );
}
