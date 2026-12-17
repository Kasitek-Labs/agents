import kasitekMarkUrl from "../assets/kasitek-mark.svg";

export function KasitekMark({ size = 26, className = "brand-mark" }: { size?: number; className?: string }) {
  return (
    <img
      src={kasitekMarkUrl}
      alt=""
      width={size}
      height={size}
      className={className}
      draggable={false}
      aria-hidden="true"
    />
  );
}
