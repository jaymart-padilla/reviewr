'use client';

import { useState } from 'react';
import { Palette } from 'lucide-react';
import { DropdownMenuCheckboxItem } from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { isBoring, setBoring } from '@/components/theme/boring-mode';

export function BoringModeItem() {
  // safe to read <html> here: a menu's items only render in the browser, once it is opened
  const [checked, setChecked] = useState(isBoring);

  return (
    <DropdownMenuCheckboxItem
      className="justify-between gap-6 pr-2 *:data-[slot$=-indicator]:hidden"
      checked={checked}
      onCheckedChange={(on) => {
        setBoring(on);
        setChecked(on);
      }}
    >
      <span className="flex items-center gap-2">
        <Palette className="colorful-icon" />
        Boring Mode
      </span>
      {/* only shows the state: the whole row is the control */}
      <Switch size="sm" checked={checked} className="border-foreground/30" inert />
    </DropdownMenuCheckboxItem>
  );
}
