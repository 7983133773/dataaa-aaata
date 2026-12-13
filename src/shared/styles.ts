export type MessageStylePreset =
  | 'clean'
  | 'bold_card'
  | 'vip_banner'
  | 'mono_box'
  | 'minimal_frame';

export interface StylePresetOption {
  id: MessageStylePreset;
  label: string;
  description: string;
}

export const STYLE_PRESETS: StylePresetOption[] = [
  { id: 'clean', label: 'Clean', description: 'Exact message text without extra framing' },
  { id: 'bold_card', label: 'Bold Card', description: 'Bold headline with clean divider lines' },
  { id: 'vip_banner', label: 'VIP Banner', description: 'Framed header box with GOD AYUSH OFFICIAL branding' },
  { id: 'mono_box', label: 'Mono Box', description: 'Monospace code-style highlight block' },
  { id: 'minimal_frame', label: 'Minimal Frame', description: 'Pointer lead-in with clean signature' },
];

export function applyMessageStyle(text: string, preset: MessageStylePreset = 'clean'): string {
  const trimmed = text.trim();
  if (!trimmed || preset === 'clean') {
    return text;
  }

  const lines = trimmed.split('\n');
  const firstLine = lines[0]?.trim() || '';
  const restLines = lines.slice(1).join('\n').trim();

  switch (preset) {
    case 'bold_card': {
      const header = `*${firstLine.replace(/^\*+|\*+$/g, '')}*`;
      const body = restLines ? `\n${restLines}` : '';
      return `━━━━━━━━━━━━━━\n${header}${body}\n━━━━━━━━━━━━━━`;
    }
    case 'vip_banner': {
      return `┏━━━━━━━━━━━━━┓\n*✦ GOD AYUSH OFFICIAL ✦*\n┗━━━━━━━━━━━━━┛\n\n${trimmed}\n\n`;
    }
    case 'mono_box': {
      return `*✦ Update ✦*\n\`\`\`\n${trimmed}\n\`\`\``;
    }
    case 'minimal_frame': {
      return `▸ *${firstLine.replace(/^\*+|\*+$/g, '')}*${restLines ? `\n\n${restLines}` : ''}`;
    }
    default:
      return text;
  }
}
