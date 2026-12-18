import * as React from "react";
import { cn } from "../../lib/utils";

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, type, ...props }, ref) => (
    <input
      ref={ref}
      type={type}
      className={cn(
        "w-full rounded-none border-2 border-ink bg-white px-3 py-3 font-sans text-base leading-normal text-ink outline-none placeholder:text-[#a39b88] focus:shadow-[0_0_0_3px_#d8ff3e]",
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = "Input";
