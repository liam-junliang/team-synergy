import type { ReactNode } from 'react';
import LanguageSwitcher from './LanguageSwitcher';

export function WorkspaceMark() {
  return <span className="grid size-8 shrink-0 grid-cols-2 gap-1 rounded-lg bg-cyan-600 p-1.5" aria-hidden="true">
    <i className="rounded-sm bg-white" /><i className="rounded-sm bg-cyan-200" />
    <i className="rounded-sm bg-cyan-200" /><i className="rounded-sm bg-white" />
  </span>;
}

export function SignInPanel({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return <main className="grid min-h-dvh min-w-0 place-items-center bg-slate-100 px-4 py-6">
    <section className="ui-surface w-full max-w-md shadow-lg shadow-slate-900/5" aria-labelledby="sign-in-title">
      <header className="flex items-center justify-between gap-3 rounded-t-2xl bg-slate-950 px-5 py-4 text-white sm:px-7">
        <div className="flex items-center gap-2.5"><WorkspaceMark /><strong className="text-base tracking-tight">Team Synergy</strong></div>
        <LanguageSwitcher />
      </header>
      <div className="p-5 sm:p-7">
        <h1 id="sign-in-title" className="text-2xl font-bold tracking-tight text-slate-950">{title}</h1>
        <p className="mb-5 mt-2 break-words text-sm leading-6 text-slate-600">{description}</p>
        {children}
      </div>
    </section>
  </main>;
}
