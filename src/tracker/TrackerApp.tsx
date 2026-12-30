import { useState, useEffect } from 'react';
import { useTrackerData } from './db';
import { Header } from './components/Header';
import { HomeScreen } from './components/HomeScreen';
import { JobScreen } from './components/JobScreen';
import { InvoiceNewScreen } from './components/InvoiceNewScreen';
import { InvoiceViewScreen } from './components/InvoiceViewScreen';
import { InvoicesListScreen } from './components/InvoicesListScreen';
import { QuoteNewScreen } from './components/QuoteNewScreen';
import { QuoteViewScreen } from './components/QuoteViewScreen';
import { QuotesListScreen } from './components/QuotesListScreen';
import { SettingsScreen } from './components/SettingsScreen';
import { ReceiptsListScreen } from './components/ReceiptsListScreen';
import { ReceiptScreen } from './components/ReceiptScreen';

interface ParsedRoute {
  view:
    | 'home'
    | 'job-new'
    | 'job-detail'
    | 'invoice-new'
    | 'invoice-detail'
    | 'invoices'
    | 'quote-new'
    | 'quote-detail'
    | 'quotes'
    | 'settings'
    | 'receipts'
    | 'receipt';
  jobId?: string;
  receiptId?: string;
  invoiceId?: string;
  quoteId?: string;
}

function parseHash(hash: string): ParsedRoute {
  const clean = hash.replace(/^#/, '');
  if (!clean || clean === '/' || clean === '') {
    return { view: 'home' };
  }
  if (clean === '/job/new') {
    return { view: 'job-new' };
  }
  if (clean.startsWith('/job/')) {
    const id = clean.slice('/job/'.length).split('?')[0];
    return { view: 'job-detail', jobId: id };
  }
  if (clean.startsWith('/invoice/new')) {
    const search = clean.includes('?') ? clean.slice(clean.indexOf('?')) : '';
    const params = new URLSearchParams(search);
    return { view: 'invoice-new', jobId: params.get('job') || '', quoteId: params.get('quote') || undefined };
  }
  if (clean.startsWith('/invoice/')) {
    const id = clean.slice('/invoice/'.length).split('?')[0];
    return { view: 'invoice-detail', invoiceId: id };
  }
  if (clean === '/invoices') {
    return { view: 'invoices' };
  }
  if (clean.startsWith('/quote/new')) {
    const params = new URLSearchParams(clean.includes('?') ? clean.slice(clean.indexOf('?')) : '');
    return { view: 'quote-new', jobId: params.get('job') || '' };
  }
  if (clean.startsWith('/quote/')) {
    const [id, edit] = clean.slice('/quote/'.length).split('?')[0]!.split('/');
    return { view: edit === 'edit' ? 'quote-new' : 'quote-detail', quoteId: id };
  }
  if (clean === '/quotes') {
    return { view: 'quotes' };
  }
  if (clean === '/receipts') {
    return { view: 'receipts' };
  }
  if (clean.startsWith('/receipt/')) {
    const id = clean.slice('/receipt/'.length);
    return { view: 'receipt', receiptId: id === 'new' ? undefined : id };
  }
  if (clean === '/settings') {
    return { view: 'settings' };
  }
  return { view: 'home' };
}

export function TrackerApp() {
  const { loaded, settings, jobs, entries, invoices, quotes, receipts, lists, rates, syncStatus } = useTrackerData();
  const [hash, setHash] = useState(() => window.location.hash || '#/');

  useEffect(() => {
    const handleHashChange = () => {
      setHash(window.location.hash || '#/');
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  const route = parseHash(hash);

  return (
    <div className="min-h-screen bg-paper text-ink flex flex-col font-sans print:bg-white">
      <Header currentPath={hash} syncStatus={syncStatus} />

      {/* Screens start their forms from the data, so wait for the first load. */}
      <main className="flex-1">
        {loaded && (<>
        {route.view === 'home' && (
          <HomeScreen jobs={jobs} entries={entries} invoices={invoices} />
        )}

        {route.view === 'job-new' && (
          <JobScreen
            mode="new"
            jobs={jobs}
            entries={entries}
            invoices={invoices}
            settings={settings}
            rates={rates}
          />
        )}

        {route.view === 'job-detail' && (
          <JobScreen
            mode="detail"
            jobId={route.jobId}
            jobs={jobs}
            entries={entries}
            invoices={invoices}
            settings={settings}
            rates={rates}
          />
        )}

        {route.view === 'invoice-new' && (
          <InvoiceNewScreen
            jobId={route.jobId || ''}
            jobs={jobs}
            entries={entries}
            invoices={invoices}
            receipts={receipts}
            settings={settings}
            quote={quotes.find((q) => q._id === route.quoteId)}
          />
        )}

        {route.view === 'invoice-detail' && (
          <InvoiceViewScreen
            invoiceId={route.invoiceId || ''}
            invoices={invoices}
            entries={entries}
          />
        )}

        {route.view === 'invoices' && (
          <InvoicesListScreen invoices={invoices} entries={entries} />
        )}

        {route.view === 'quote-new' && (
          // keyed so moving from one quote form to another starts a fresh form
          <QuoteNewScreen
            key={hash}
            jobId={route.jobId || ''}
            quoteId={route.quoteId}
            jobs={jobs}
            quotes={quotes}
            settings={settings}
            rates={rates}
          />
        )}

        {route.view === 'quote-detail' && (
          <QuoteViewScreen quoteId={route.quoteId || ''} quotes={quotes} invoices={invoices} />
        )}

        {route.view === 'quotes' && <QuotesListScreen quotes={quotes} />}

        {route.view === 'receipts' && <ReceiptsListScreen receipts={receipts} lists={lists} />}

        {route.view === 'receipt' && (
          // keyed so moving between receipts starts a fresh form
          <ReceiptScreen key={hash} receiptId={route.receiptId} receipts={receipts} invoices={invoices} jobs={jobs} lists={lists} />
        )}

        {route.view === 'settings' && (
          <SettingsScreen settings={settings} syncStatus={syncStatus} />
        )}
        </>)}
      </main>
    </div>
  );
}

export default TrackerApp;
