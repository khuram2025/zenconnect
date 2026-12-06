import * as S from "@radix-ui/react-switch";
export function Switch({ checked, onCheckedChange, id, disabled }: { checked: boolean; onCheckedChange: (v: boolean) => void; id?: string; disabled?: boolean }) {
  return (
    <S.Root id={id} checked={checked} onCheckedChange={onCheckedChange} disabled={disabled} className="disabled:cursor-not-allowed disabled:opacity-50 relative h-5 w-9 shrink-0 rounded-full bg-input transition-colors data-[state=checked]:bg-primary">
      <S.Thumb className="block h-4 w-4 translate-x-0.5 rounded-full bg-white shadow transition-transform data-[state=checked]:translate-x-[18px]" />
    </S.Root>
  );
}
