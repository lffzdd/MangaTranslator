import React from "react";

type Variant = "primary" | "outline" | "ghost" | "danger" | "quiet";
type Size = "sm" | "md" | "lg";

const VARIANTS: Record<Variant, string> = {
  primary: "bg-main text-on-main border border-transparent hover:opacity-90",
  outline: "bg-panel text-ink border border-line hover:border-ink2",
  ghost: "bg-transparent text-main border border-main hover:bg-main-soft",
  danger: "bg-accent text-white border border-transparent hover:opacity-90",
  quiet: "bg-transparent text-ink2 border border-transparent hover:text-ink hover:bg-sunk",
};

const SIZES: Record<Size, string> = {
  sm: "h-8 px-3 text-[13px] rounded-lg gap-1.5",
  md: "h-[38px] px-4 text-sm rounded-[10px] gap-2",
  lg: "h-11 px-5 text-[15px] rounded-[10px] gap-2",
};

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "outline", size = "md", className = "", type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={`inline-flex shrink-0 items-center justify-center whitespace-nowrap font-bold transition disabled:cursor-not-allowed disabled:opacity-45 ${VARIANTS[variant]} ${SIZES[size]} ${className}`}
      {...rest}
    />
  );
});

/** Rounded filter chip: one of a set, the chosen one filled. */
export const Chip: React.FC<{
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  tone?: "main" | "accent";
  className?: string;
}> = ({ active, onClick, children, tone = "main", className = "" }) => (
  <button
    type="button"
    aria-pressed={active}
    onClick={onClick}
    className={`h-[34px] shrink-0 whitespace-nowrap rounded-full px-3.5 text-sm transition ${
      active
        ? tone === "accent"
          ? "bg-accent font-bold text-white"
          : "bg-main font-bold text-on-main"
        : "border border-line bg-panel text-ink hover:border-ink2"
    } ${className}`}
  >
    {children}
  </button>
);
