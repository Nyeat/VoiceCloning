// Pick who a booking or an upload is for: a dropdown of the studio's users
// (never super users), or a new email for someone who has not signed up yet.
// A new address works the same: when they sign up with it they see their
// booking or voice, and the emails start from then on.
import React, { useState } from 'react';
import { cn } from '@/lib/utils';

const NEW = '__new__';
export const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

export function UserPicker({
  users = [], email, name, onChange, disabled = false, inputClass = '', emptyLabel = 'Choose a person…', idPrefix = 'user',
}) {
  const typed = String(email || '').trim().toLowerCase();
  const known = users.find((user) => user.email === typed);
  // null until the person picks: then a typed email that is not (yet) in the
  // list, e.g. while the list is still loading, shows the email box.
  const [picked, setTyping] = useState(null);
  const typing = picked ?? (Boolean(typed) && !known);
  const value = known && !typing ? known.email : (typing ? NEW : '');
  const badEmail = Boolean(typed) && !EMAIL_SHAPE.test(typed);

  function pick(next) {
    if (next === NEW) { setTyping(true); onChange({ email: '', name: '' }); return; }
    setTyping(false);
    const user = users.find((entry) => entry.email === next);
    onChange({ email: user?.email || '', name: user?.name || '' });
  }

  return (
    <div className="space-y-2">
      <select
        id={`${idPrefix}-pick`}
        value={value}
        disabled={disabled}
        onChange={(event) => pick(event.target.value)}
        className={cn('block w-full rounded-lg border border-slate-300 bg-white px-2 text-sm', inputClass)}
      >
        <option value="">{emptyLabel}</option>
        {users.map((user) => (
          <option key={user.email} value={user.email}>
            {user.name ? `${user.name} · ${user.email}` : user.email}{user.signedUp ? '' : ' · not signed up yet'}
          </option>
        ))}
        <option value={NEW}>+ New email (not signed up yet)</option>
      </select>
      {typing && (
        <>
          <label className="block text-xs font-medium text-slate-600">Their email (please include)
            <input
              id={`${idPrefix}-email`}
              type="email"
              value={email || ''}
              disabled={disabled}
              autoFocus
              placeholder="name@gmail.com"
              aria-invalid={badEmail}
              onChange={(event) => onChange({ email: event.target.value, name })}
              className={cn('mt-1 block w-full rounded-lg border bg-white px-3 text-sm', inputClass, badEmail ? 'border-rose-400' : 'border-slate-300')}
            />
          </label>
          {badEmail && <p className="text-[11px] font-medium text-rose-700">That email does not look right.</p>}
          <label className="block text-xs font-medium text-slate-600">Their name (please include)
            <input
              value={name || ''}
              maxLength={80}
              disabled={disabled}
              placeholder="e.g. Dr Lim"
              onChange={(event) => onChange({ email, name: event.target.value })}
              className={cn('mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 text-sm', inputClass)}
            />
          </label>
          <p className="text-[11px] text-slate-500">They do not need an account yet: once they sign up with this email they see where they are and start getting the emails.</p>
        </>
      )}
    </div>
  );
}
