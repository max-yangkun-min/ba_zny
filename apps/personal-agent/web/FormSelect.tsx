import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@blade-hq/ui/components/select';
import './form-select.css';

type Option = { value: string; label: string; disabled?: boolean };

// Share platform keyboard/focus behavior and one PA appearance across forms.
export function FormSelect({ id, label, value, options, disabled, required, onValueChange }: {
  id?: string; label: string; value: string; options: Option[];
  disabled?: boolean; required?: boolean; onValueChange: (value: string) => void;
}) {
  const empty = options.find(option => option.value === '');
  const placeholderOnly = required || empty?.disabled;
  return <Select value={!value && placeholderOnly ? undefined : `value:${value}`}  disabled={disabled} required={required}
    onValueChange={next => onValueChange(next.slice('value:'.length))}>
    <SelectTrigger id={id} aria-label={label} className="pa-form-select"><SelectValue placeholder={empty?.label ?? '请选择'} /></SelectTrigger>
    <SelectContent position="popper" className="pa-form-select-menu">
      {options.filter(option => option.value !== '' || !placeholderOnly).map(option => <SelectItem key={option.value} value={`value:${option.value}`} disabled={option.disabled}>{option.label}</SelectItem>)}
    </SelectContent>
  </Select>;
}
