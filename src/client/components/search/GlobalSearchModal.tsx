import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ClipboardList, Loader2, Package, Search, Store, UserRound, X } from 'lucide-react';
import { api, ApiClientError } from '@/client/lib/api';
import { formatPackingLabel } from '@/shared/labels';
import type { GlobalSearchResponseDTO } from '@/shared/types';

interface SearchResultItem {
  key: string;
  group: 'orders' | 'customers' | 'subMerchants' | 'products';
  to: string;
  primary: string;
  secondary: string;
  badge?: string;
  badgeTone?: 'blue' | 'emerald' | 'amber' | 'red' | 'slate';
  code?: string;
  phone?: string;
}

const EMPTY_RESULTS: GlobalSearchResponseDTO = {
  query: '',
  orders: [],
  customers: [],
  subMerchants: [],
  products: [],
};

const GROUP_META: Record<SearchResultItem['group'], { title: string; icon: typeof Search }> = {
  orders: { title: 'الطلبات', icon: ClipboardList },
  customers: { title: 'العملاء', icon: Store },
  subMerchants: { title: 'التجار الفرعيون', icon: UserRound },
  products: { title: 'الأصناف', icon: Package },
};

const BADGE_CLASSES: Record<NonNullable<SearchResultItem['badgeTone']>, string> = {
  blue: 'bg-blue-100 text-blue-800 dark:bg-blue-950/70 dark:text-blue-200',
  emerald: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-200',
  amber: 'bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-100',
  red: 'bg-red-100 text-red-800 dark:bg-red-950/70 dark:text-red-200',
  slate: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
};

export function GlobalSearchModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<GlobalSearchResponseDTO>(EMPTY_RESULTS);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setResults(EMPTY_RESULTS);
      setLoading(false);
      setError(null);
      setActiveIndex(0);
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setResults(EMPTY_RESULTS);
      setLoading(false);
      setError(null);
      setActiveIndex(0);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      void api.search
        .query(trimmed, controller.signal)
        .then((data) => {
          if (controller.signal.aborted) return;
          setResults(data);
          setActiveIndex(0);
          setLoading(false);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setError(err instanceof ApiClientError ? err.message : 'تعذر تنفيذ البحث السريع');
          setLoading(false);
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query]);

  const flatItems = useMemo<SearchResultItem[]>(() => {
    const list: SearchResultItem[] = [];
    for (const order of results.orders) {
      const statusLabel =
        order.fulfillmentStatus === 'dispatched'
          ? 'تم الخروج'
          : order.fulfillmentStatus === 'cancelled'
            ? 'ملغي'
            : 'متبقي';
      const badgeTone =
        order.fulfillmentStatus === 'dispatched'
          ? 'emerald'
          : order.fulfillmentStatus === 'cancelled'
            ? 'red'
            : 'amber';
      const detailParts = [
        order.recipientLabel !== order.customerName ? `المستلم: ${order.recipientLabel}` : '',
        order.deliveryLocation,
        order.warehouseRef ? `مخزن: ${order.warehouseRef}` : '',
      ].filter(Boolean);
      list.push({
        key: `order-${order.id}`,
        group: 'orders',
        to: `/daily-sheets/${order.dailySheetId}?orderId=${order.id}`,
        code: `#${order.sheetNumber}`,
        primary: order.customerName,
        secondary: detailParts.join(' · ') || order.sheetDate,
        phone: order.deliveryPhone || undefined,
        badge: statusLabel,
        badgeTone,
      });
    }
    for (const customer of results.customers) {
      list.push({
        key: `customer-${customer.id}`,
        group: 'customers',
        to: `/customers?search=${encodeURIComponent(customer.clientCode || customer.name)}`,
        code: customer.clientCode,
        primary: customer.name,
        secondary: customer.defaultLocation || 'عميل رئيسي',
        phone: customer.defaultPhone || undefined,
      });
    }
    for (const merchant of results.subMerchants) {
      list.push({
        key: `merchant-${merchant.id}`,
        group: 'subMerchants',
        to: `/customers?search=${encodeURIComponent(merchant.name)}`,
        code: merchant.customerCode,
        primary: merchant.name,
        secondary: [merchant.customerName, merchant.location].filter(Boolean).join(' · '),
        phone: merchant.phone || undefined,
        badge: 'تاجر فرعي',
        badgeTone: 'amber',
      });
    }
    for (const product of results.products) {
      list.push({
        key: `product-${product.id}`,
        group: 'products',
        to: `/catalog?search=${encodeURIComponent(product.code)}`,
        code: product.code,
        primary: product.name,
        secondary: formatPackingLabel(product.packingCapacity, product.itemType),
        badge: product.isActive ? 'نشط' : 'موقوف',
        badgeTone: product.isActive ? 'emerald' : 'slate',
      });
    }
    return list;
  }, [results]);

  const grouped = useMemo(() => {
    const order: Array<SearchResultItem['group']> = ['orders', 'customers', 'subMerchants', 'products'];
    const sections: Array<{ group: SearchResultItem['group']; items: Array<{ item: SearchResultItem; flatIndex: number }> }> = [];
    for (const group of order) {
      const items: Array<{ item: SearchResultItem; flatIndex: number }> = [];
      flatItems.forEach((item, flatIndex) => {
        if (item.group === group) items.push({ item, flatIndex });
      });
      if (items.length > 0) sections.push({ group, items });
    }
    return sections;
  }, [flatItems]);

  useEffect(() => {
    if (!open) return;
    const node = itemRefs.current[activeIndex];
    node?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  if (!open) return null;

  const choose = (item: SearchResultItem) => {
    onClose();
    navigate(item.to);
  };

  const trimmed = query.trim();

  return (
    <div
      className="no-print fixed inset-0 z-[70] flex items-start justify-center bg-slate-950/60 p-3 pt-[8vh] backdrop-blur-xs sm:p-4 sm:pt-[10vh]"
      role="dialog"
      aria-modal="true"
      aria-label="البحث السريع"
      onClick={onClose}
    >
      <div
        className="flex max-h-[80dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-slate-200 px-3.5 py-3 dark:border-slate-800">
          <Search className="h-4 w-4 shrink-0 text-slate-400 dark:text-slate-400" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
                return;
              }
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                if (flatItems.length > 0) {
                  setActiveIndex((prev) => (prev + 1) % flatItems.length);
                }
                return;
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault();
                if (flatItems.length > 0) {
                  setActiveIndex((prev) => (prev - 1 + flatItems.length) % flatItems.length);
                }
                return;
              }
              if (event.key === 'Enter' && flatItems[activeIndex]) {
                event.preventDefault();
                choose(flatItems[activeIndex]);
              }
            }}
            placeholder="ابحث برقم الأوردر، الهاتف، المستلم، كود العميل، أو كود الصنف..."
            aria-label="البحث السريع"
            className="h-8 min-w-0 flex-1 bg-transparent text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-slate-100 dark:placeholder:text-slate-500"
          />
          {loading && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-blue-600 dark:text-blue-400" />}
          <button
            type="button"
            onClick={onClose}
            aria-label="إغلاق البحث"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {trimmed.length < 2 ? (
            <p className="px-3 py-10 text-center text-xs text-slate-500 dark:text-slate-400">
              اكتب حرفين على الأقل للبحث الفوري في الطلبات والعملاء والتجار والأصناف.
            </p>
          ) : error ? (
            <p role="alert" className="mx-2 my-4 rounded-xl bg-red-50 px-3 py-2.5 text-center text-xs font-semibold text-red-700 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </p>
          ) : !loading && flatItems.length === 0 ? (
            <p className="px-3 py-10 text-center text-xs text-slate-500 dark:text-slate-400">
              لا توجد نتائج مطابقة لـ «{trimmed}».
            </p>
          ) : (
            <div className="space-y-3 py-1">
              {grouped.map((section) => {
                const Icon = GROUP_META[section.group].icon;
                return (
                  <div key={section.group}>
                    <div className="flex items-center gap-1.5 px-2.5 pb-1 text-[11px] font-bold text-slate-500 dark:text-slate-400">
                      <Icon className="h-3.5 w-3.5" />
                      <span>{GROUP_META[section.group].title}</span>
                      <span className="tabular-nums text-slate-400 dark:text-slate-500">({section.items.length})</span>
                    </div>
                    <div className="space-y-0.5">
                      {section.items.map(({ item, flatIndex }) => {
                        const active = flatIndex === activeIndex;
                        return (
                          <button
                            key={item.key}
                            ref={(el) => {
                              itemRefs.current[flatIndex] = el;
                            }}
                            type="button"
                            onMouseEnter={() => setActiveIndex(flatIndex)}
                            onClick={() => choose(item)}
                            className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-right transition-colors ${
                              active
                                ? 'bg-blue-50 text-slate-900 dark:bg-blue-950/60 dark:text-white'
                                : 'text-slate-800 hover:bg-slate-50 dark:text-slate-100 dark:hover:bg-slate-800/70'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {item.code ? (
                                  <span
                                    dir="ltr"
                                    className="tabular-nums shrink-0 rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[11px] font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-200"
                                  >
                                    {item.code}
                                  </span>
                                ) : null}
                                <span className="truncate text-sm font-bold">{item.primary}</span>
                                {item.badge && item.badgeTone ? (
                                  <span className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${BADGE_CLASSES[item.badgeTone]}`}>
                                    {item.badge}
                                  </span>
                                ) : null}
                              </div>
                              <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                                {item.secondary}
                              </p>
                            </div>
                            {item.phone ? (
                              <span
                                dir="ltr"
                                className="tabular-nums shrink-0 rounded-md border border-slate-200 bg-white px-2 py-0.5 font-mono text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300"
                              >
                                {item.phone}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="hidden items-center justify-between border-t border-slate-200 bg-slate-50/80 px-3.5 py-2 text-[11px] text-slate-500 sm:flex dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
          <span>استخدم الأسهم ↑ ↓ للتنقل و Enter للفتح</span>
          <span dir="ltr" className="font-mono">Esc للإغلاق</span>
        </div>
      </div>
    </div>
  );
}
