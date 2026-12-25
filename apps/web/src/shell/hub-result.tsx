/** A record found by Hub, as the phone's search and the chat's sources draw it. */
export const hubResultClass =
  'flex min-h-touch w-full cursor-pointer flex-col gap-2xs rounded-lg px-xs py-xs text-left transition-colors hover:bg-muted/60 focus-visible:outline focus-visible:outline-accent';

export function HubResultLines({
  title,
  titleClassName,
  excerpt,
  meta,
}: {
  title: string;
  titleClassName: string;
  excerpt?: string;
  meta: string;
}) {
  return (
    <>
      <span className={`${titleClassName} text-body text-foreground`}>{title}</span>
      {excerpt && excerpt !== title && <span className="line-clamp-2 text-label text-muted-foreground">{excerpt}</span>}
      <span className="text-caption text-muted-foreground">{meta}</span>
    </>
  );
}
