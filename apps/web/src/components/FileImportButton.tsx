'use client';

export function FileImportButton(props: {
  accept: string;
  label?: string;
  onText: (text: string, fileName: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className={`btn sm ghost file-import${props.disabled ? ' is-disabled' : ''}`}>
      {props.label ?? 'Import file'}
      <input
        type="file"
        accept={props.accept}
        disabled={props.disabled}
        className="sr-only"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => {
            props.onText(String(reader.result ?? ''), file.name);
          };
          reader.readAsText(file);
        }}
      />
    </label>
  );
}
