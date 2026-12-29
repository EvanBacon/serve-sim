// iOS-style toggle switch shared across the settings sidebar and tool panels.
export function SettingSwitch({
  label,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`flex shrink-0 items-center justify-end rounded-full border-none bg-transparent p-0 ${disabled ? "cursor-default" : "cursor-pointer"}`}
    >
      {/* The pill is a child so touch screens can grow the target around it. */}
      <span
        className={`relative block h-[18px] w-8 rounded-full [transition:background_0.15s] ${checked && !disabled ? "bg-tint" : "bg-ink/20"}`}
      >
        <span
          className={`absolute top-[2px] size-[14px] rounded-full shadow-[0_1px_2px_rgba(0,0,0,0.2)] [transition:left_0.15s] ${disabled ? "bg-white/50" : "bg-white"}`}
          style={{ left: checked ? 16 : 2 }}
        />
      </span>
    </button>
  );
}
