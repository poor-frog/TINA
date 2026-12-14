import { Checkbox } from "@/components/liquid-glass/controls/Checkbox";

const timeFormat = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZoneName: "shortOffset",
});

export function AutoJoinCheckbox({ checked, onChange, scheduledAt, disabled }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  scheduledAt: string;
  disabled?: boolean;
}) {
  const time = new Date(scheduledAt);
  const description = checked && Number.isFinite(time.getTime())
    ? `Scheduled auto-join: ${timeFormat.format(time)}.`
    : undefined;

  return <Checkbox label="Let TINA join automatically" size="sm" checked={checked}
    onChange={onChange} disabled={disabled} description={description} />;
}
