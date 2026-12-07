type SkeletonLayout = 'list' | 'grid' | 'article' | 'session' | 'keywords';

export function ContentSkeleton({layout = 'list', label, count}: {layout?: SkeletonLayout; label: string; count?: number}) {
  const size = count ?? (layout === 'article' || layout === 'session' ? 3 : 4);
  return <div className="content-skeleton" data-layout={layout} role="status" aria-label={label}>
    <div className="content-skeleton-layout" aria-hidden="true">
      {Array.from({length:size}, (_, index)=><div key={index} className="skeleton-item">
        <span className="skeleton-thumbnail" />
        <span className="skeleton-copy"><span /><span /></span>
        <span className="skeleton-meta" />
      </div>)}
    </div>
  </div>;
}
