import React, { useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { DayPicker } from "react-day-picker";
import "react-day-picker/style.css";
import { isAlbumDate } from "../../../../src/line/album-lookup";
import { fromBangkok, toBangkok } from "../fields";
import { Button } from "./ui";

export type AlbumDateRange = { startDate: string | null; endDate: string | null };

function calendarDate(value: string | null): Date | undefined {
  if (!value || !isAlbumDate(value)) return;
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year!, month! - 1, day);
}

function dateLabel(value: Date): string {
  const month = String(value.getMonth() + 1).padStart(2, "0");
  return `${value.getFullYear()}-${month}-${String(value.getDate()).padStart(2, "0")}`;
}

function CalendarPopover({ label, children }: { label: string; children: React.ReactNode }) {
  return <Popover.Root>
    <Popover.Trigger render={<Button variant="secondary" size="sm" />}>{label}</Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner sideOffset={6} collisionPadding={8} className="calendar-positioner">
        <Popover.Popup className="calendar-popup" aria-label={label}>{children}</Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

const calendarLimit = { startMonth: new Date(1900, 0), endMonth: new Date(9999, 11) };

export function isValidAlbumRange({ startDate, endDate }: AlbumDateRange): boolean {
  return startDate === null && endDate === null
    || startDate !== null && endDate !== null && isAlbumDate(startDate) && isAlbumDate(endDate) && startDate <= endDate;
}

export function AlbumDateRangePicker({ value, onChange }: {
  value: AlbumDateRange;
  onChange: (range: AlbumDateRange) => void;
}) {
  const from = calendarDate(value.startDate);
  const to = calendarDate(value.endDate);
  return <div className="album-date-controls">
    <div className="album-date-inputs">
      <label>First photo added
        <input type="text" placeholder="YYYY-MM-DD" value={value.startDate ?? ""}
          onChange={e => onChange({ ...value, startDate: e.target.value || null })} />
      </label>
      <label>Last photo added
        <input type="text" placeholder="YYYY-MM-DD" value={value.endDate ?? ""}
          onChange={e => onChange({ ...value, endDate: e.target.value || null })} />
      </label>
    </div>
    <div className="footer-actions">
      <CalendarPopover label="Choose date range">
        <DayPicker {...calendarLimit} mode="range" autoFocus defaultMonth={from}
          selected={from ? { from, to } : undefined}
          onSelect={range => onChange({
            startDate: range?.from ? dateLabel(range.from) : null,
            endDate: range?.to ? dateLabel(range.to) : null,
          })} />
      </CalendarPopover>
      {(value.startDate || value.endDate) && <Button variant="ghost" size="sm"
        onClick={() => onChange({ startDate: null, endDate: null })}>Clear range</Button>}
    </div>
  </div>;
}

export function BangkokCutoffPicker({ id, label, value, onChange, describedBy }: {
  id?: string;
  label: string;
  value: string | null;
  onChange: (cutoff: string | null) => void;
  describedBy?: string;
}) {
  const [open, setOpen] = useState(false);
  const [bangkokDate, bangkokTime] = value ? toBangkok(value).split("T") : ["", ""];
  const selected = calendarDate(bangkokDate!);
  const bangkokToday = calendarDate(toBangkok(new Date().toISOString()).slice(0, 10));
  const update = (date: string, time: string) => {
    if (!isAlbumDate(date) || !time) return;
    onChange(fromBangkok(`${date}T${time}`));
  };

  return <div className="album-date-controls" aria-describedby={describedBy}>
    <div className="album-date-inputs">
      <label>{label} date
        <input id={id} type="date" min="1900-01-01" max="9999-12-31" value={bangkokDate}
          onChange={e => e.target.value ? update(e.target.value, bangkokTime || "00:00") : onChange(null)} />
      </label>
      <label>Bangkok time
        <input type="time" step="0.001" disabled={!value} value={bangkokTime}
          onChange={e => update(bangkokDate!, e.target.value)} />
      </label>
    </div>
    <div className="footer-actions">
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger render={<Button variant="secondary" size="sm" />}>Choose cutoff date</Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner sideOffset={6} collisionPadding={8} className="calendar-positioner">
            <Popover.Popup className="calendar-popup" aria-label="Choose cutoff date">
              <DayPicker {...calendarLimit} mode="single" autoFocus today={bangkokToday}
                defaultMonth={selected ?? bangkokToday} selected={selected}
                onSelect={date => {
                  if (date) update(dateLabel(date), bangkokTime || "00:00");
                  setOpen(false);
                }} />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {value && <Button variant="ghost" size="sm" onClick={() => onChange(null)}>Clear cutoff</Button>}
    </div>
  </div>;
}
