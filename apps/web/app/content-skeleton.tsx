type SkeletonLayout = 'list' | 'grid' | 'article' | 'session' | 'keywords' |
  'plugins' | 'settings' | 'indexing' | 'evidence' | 'inspector' | 'document' | 'slides';

function Lines({count=2}: {count?:number}) {
  return <span className="skeleton-copy">{Array.from({length:count},(_,index)=><span key={index}/>)}</span>;
}

function SkeletonItem({layout}: {layout:SkeletonLayout}) {
  switch(layout) {
    case 'keywords':
      return <div className="skeleton-item skeleton-chip"/>;
    case 'session':
      return <div className="skeleton-item skeleton-session">
        <span className="skeleton-thumbnail"/><Lines/><span className="skeleton-action"/>
      </div>;
    case 'plugins':
      return <div className="skeleton-item skeleton-plugin">
        <span className="skeleton-thumbnail"/><Lines/><span className="skeleton-action"/>
      </div>;
    case 'settings':
      return <div className="skeleton-item skeleton-setting">
        <Lines/><span className="skeleton-control"/>
      </div>;
    case 'indexing':
      return <div className="skeleton-item skeleton-index-item">
        <Lines/><span className="skeleton-meta"/><span className="skeleton-meta"/>
      </div>;
    case 'evidence':
      return <div className="skeleton-item skeleton-evidence">
        <span className="skeleton-source"/><Lines count={3}/><span className="skeleton-link"/>
      </div>;
    case 'inspector':
      return <div className="skeleton-item skeleton-inspector">
        <Lines count={1}/><span className="skeleton-thumbnail"/><Lines count={4}/>
      </div>;
    case 'slides':
      return <div className="skeleton-item skeleton-slide"><Lines count={3}/><span className="skeleton-thumbnail"/></div>;
    case 'document':
      return <div className="skeleton-item skeleton-document"><Lines count={7}/></div>;
    case 'article':
      return <div className="skeleton-item"><Lines count={4}/></div>;
    default:
      return <div className="skeleton-item"><span className="skeleton-thumbnail"/><Lines/><span className="skeleton-meta"/></div>;
  }
}

const defaultCounts: Partial<Record<SkeletonLayout,number>>={
  session:1,inspector:1,document:1,slides:1,article:2,evidence:2,plugins:2,keywords:6,
};

export function ContentSkeleton({layout='list',label,count}: {layout?:SkeletonLayout;label:string;count?:number}) {
  const size=count??defaultCounts[layout]??4;
  return <div className="content-skeleton" data-layout={layout} role="status" aria-label={label}>
    <div className="content-skeleton-layout" aria-hidden="true">
      {layout==='indexing' && <div className="skeleton-metrics">
        {Array.from({length:3},(_,index)=><div className="skeleton-item" key={index}><Lines/></div>)}
      </div>}
      {Array.from({length:size},(_,index)=><SkeletonItem key={index} layout={layout}/>)}
    </div>
  </div>;
}
