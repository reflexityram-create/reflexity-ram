import { useEffect, useState, useRef } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
  Plus, Pencil, Trash2, Upload, X, Check, Loader2,
  ChevronLeft, ChevronRight, ImageIcon
} from 'lucide-react';
import { toast } from 'sonner';
import AppLayout from '@/components/AppLayout';
import AdminSheet from '@/components/admin/AdminSheet';
import { WholesaleLotsSection } from '@/pages/admin/WholesaleAdmin';
import { adminApi } from '@/lib/api';
import { isStorage } from '@/lib/catalog';
import { formatStorePrice } from '@/lib/currency';
import { imageUrl } from '@/lib/imageUrl';
import { countryName } from '@/lib/madeIn';
import { readLabels } from '@/lib/readLabel';

const EMPTY_PRODUCT = {
  name: '', line: 'Desktop', generation: 'DDR4',
  brand: '', mpn: '', description: '',
  formFactor: 'UDIMM', capacity: 16, speed: 3200, cas: 'CL16', timings: '', voltage: '1.35V',
  ecc: false,
  condition: 'Used', warranty: '90 Days',
  price: 0, shippingPrice: '', stockQuantity: 0,
  countryOfOrigin: '', hsCode: '8473.30', featured: false,
  images: [],
};

// Where server memory is usually made; the label on the module says which.
const MADE_IN_COUNTRIES = [
  ['KR', 'Korea'], ['CN', 'China'], ['TW', 'Taiwan'], ['PH', 'Philippines'], ['MY', 'Malaysia'],
  ['JP', 'Japan'], ['SG', 'Singapore'], ['TH', 'Thailand'], ['VN', 'Vietnam'], ['MX', 'Mexico'],
  ['US', 'United States'], ['DE', 'Germany'], ['IN', 'India'],
];

function ImageUploader({ images, onChange, onFiles }) {
  const inputRef = useRef();
  const [uploading, setUploading] = useState(false);

  const handleFiles = async (files) => {
    if (!files.length) return;
    onFiles?.(Array.from(files)); // the label is read from the files themselves while they upload
    setUploading(true);
    try {
      const formData = new FormData();
      Array.from(files).forEach(f => formData.append('images', f));
      const { data } = await adminApi.uploadImages(formData);
      onChange([...images, ...data.images]);
      toast.success(`${data.images.length} image${data.images.length !== 1 ? 's' : ''} uploaded`);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Upload failed');
    } finally {
      setUploading(false);
    }
  };

  const removeImage = async (img, idx) => {
    try {
      if (img.publicId) await adminApi.deleteImage(img.publicId);
      onChange(images.filter((_, i) => i !== idx));
    } catch {
      toast.error('Failed to delete image');
    }
  };

  return (
    <div>
      <div className="flex flex-wrap gap-2 mb-2">
        {images.map((img, idx) => (
          <div key={idx} className="relative w-20 h-20 rounded-lg overflow-hidden bg-white/5 group">
            <img src={imageUrl(img)} alt="" className="w-full h-full object-cover" />
            <button
              type="button"
              onClick={() => removeImage(img, idx)}
              className="absolute top-1 right-1 w-5 h-5 rounded-full bg-red-500 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
            >
              <X size={10} />
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
          className="w-20 h-20 rounded-lg border border-dashed border-white/20 hover:border-white/40 flex flex-col items-center justify-center gap-1 text-neutral-500 hover:text-white transition-all"
        >
          {uploading ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}
          <span className="text-[10px]">{uploading ? 'Uploading' : 'Add'}</span>
        </button>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={e => handleFiles(e.target.files)}
      />
    </div>
  );
}

function normalizeProduct(p) {
  if (!p) return EMPTY_PRODUCT;
  return {
    ...EMPTY_PRODUCT,
    ...p,
    // Keep capacity/speed numeric-friendly for inputs
    capacity: p.capacity ?? EMPTY_PRODUCT.capacity,
    speed: p.speed ?? EMPTY_PRODUCT.speed,
    // RAM's default latency and voltage must not be filled in on an SSD
    ...(isStorage(p) ? { cas: p.cas ?? '', timings: p.timings ?? '', voltage: p.voltage ?? '' } : {}),
    // No override stored → blank field → the store's standard flat rate
    shippingPrice: p.shippingPrice ?? '',
    countryOfOrigin: p.countryOfOrigin ?? '',
    hsCode: p.hsCode ?? (isStorage(p) ? '' : '8473.30'),
    featured: Boolean(p.featured),
  };
}
// Auto-generate slug from product name (server also has a unique index).
const makeSlug = (name) =>
  name ? 'rfx-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) : '';

// Auto-generate SKU from product name.
const makeSku = (name) => {
  const base = (name || '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
  return base ? `RFX-${base}` : '';
};

// Form factors valid for a given Line. Server accepts all; laptop only SO-DIMM.
const formFactorsForLine = (line) => {
  if (line === 'Server') return ['RDIMM', 'LRDIMM', 'UDIMM', 'SO-DIMM', 'PCIe AIC'];
  if (line === 'Laptop') return ['SO-DIMM'];
  return ['UDIMM'];
};

// Compact labeled field
const Field = ({ label, required, className = '', children }) => (
  <div className={className}>
    <label className="admin-label">{label}{required && ' *'}</label>
    {children}
  </div>
);

// What the label reader found, under the "Made in" field. Only a clear "Made in ..." fills the field (on a
// new listing); everything else is a prompt to look at the stick, because the country is a customs declaration.
function MadeInNote({ note, current, onUse }) {
  if (!note) return null;
  const quote = (text) => <strong>&ldquo;{text}&rdquo;</strong>;
  let tone = 'text-neutral-500';
  let body = null;
  if (note.status === 'reading') {
    body = <><Loader2 size={11} className="inline animate-spin mr-1" />{note.text}</>;
  } else if (note.status === 'found' && current === note.code) {
    tone = 'text-emerald-600 dark:text-emerald-400';
    body = <>Read from the photo: {quote(note.evidence)}. Check it matches the stick.</>;
  } else if (note.status === 'found') {
    tone = 'text-amber-700 dark:text-amber-300';
    body = (
      <>
        The photo says {quote(note.evidence)}, but this is set to {countryName(current) || current}.{' '}
        <button type="button" className="underline" onClick={() => onUse(note.code)}>Use {note.name}</button>
      </>
    );
  } else if (note.status === 'conflict') {
    tone = 'text-amber-700 dark:text-amber-300';
    body = <>The photo names more than one country ({note.names.join(', ')}). Choose the one on the stick&rsquo;s own label.</>;
  } else if (note.status === 'hint') {
    tone = 'text-amber-700 dark:text-amber-300';
    body = <>The photo shows {quote(note.evidence)} but no &ldquo;Made in&rdquo; line. Check the stick&rsquo;s label, then choose the country.</>;
  } else if (note.status === 'error') {
    tone = 'text-red-600 dark:text-red-400';
    body = <>Couldn&rsquo;t read that photo. Choose the country by hand.</>;
  } else {
    body = <>No &ldquo;Made in&rdquo; line found in that photo. A sharp close-up of the label works best.</>;
  }
  return (
    <p className={`mt-1.5 text-[12px] leading-snug ${tone}`} role="status" data-testid="made-in-note" data-state={note.status}>
      {body}
    </p>
  );
}

function ProductModal({ product, onClose, onSave }) {
  const isEdit = !!product?._id;
  const [form, setForm] = useState(() => normalizeProduct(product));
  const [saving, setSaving] = useState(false);
  // The stock this form was opened with. Sales change stock while the form is open, so an edit sends the quantity only when it was
  // changed here, together with this number, and the server refuses the write if stock is no longer it (HTTP 409) instead of putting the old value back.
  const openedStock = useRef(isEdit && Number.isInteger(Number(product.stockQuantity)) ? Number(product.stockQuantity) : null);

  const setField = (k, v) => setForm(f => ({ ...f, [k]: v }));

  // Reads the "Made in" line off label photos (the files just chosen, or the photos already on the product).
  // A clear answer fills the field only while it is empty; the owner always has the last word.
  const [madeInNote, setMadeInNote] = useState(null);
  const readPhotos = async (sources) => {
    if (!sources.length) return;
    setMadeInNote({ status: 'reading', text: 'Starting the reader…' });
    try {
      const result = await readLabels(sources, { onStatus: (text) => setMadeInNote({ status: 'reading', text }) });
      setMadeInNote(result);
      if (result.status === 'found') setForm(f => (f.countryOfOrigin ? f : { ...f, countryOfOrigin: result.code }));
    } catch (err) {
      console.error('Label reader failed:', err);
      setMadeInNote({ status: 'error' });
    }
  };

  // An SSD card is always NVMe + PCIe AIC on the Server line, and RAM's HS code is wrong for it.
  const handleGenerationChange = (generation) => {
    setForm(f => {
      const next = { ...f, generation };
      if (generation === 'NVMe') return { ...next, line: 'Server', formFactor: 'PCIe AIC', cas: '', timings: '', voltage: '', hsCode: f.hsCode === '8473.30' ? '' : f.hsCode };
      return f.formFactor === 'PCIe AIC' ? { ...next, formFactor: 'RDIMM', hsCode: '8473.30' } : next;
    });
  };

  const handleLineChange = (line) => {
    setForm(f => {
      const valid = formFactorsForLine(line);
      const generation = line !== 'Server' && isStorage(f) ? 'DDR4' : f.generation;
      return { ...f, line, generation, hsCode: generation === f.generation ? f.hsCode : '8473.30', formFactor: valid.includes(f.formFactor) ? f.formFactor : valid[0] };
    });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.name.trim()) return toast.error('Product name is required');
    setSaving(true);
    try {
      // Slug + SKU are derived here, never shown in the form. On edit we keep
      // the product's existing slug/sku (the backend ignores slug on update).
      const capacity = Number(form.capacity);
      const speed = Number(form.speed);
      const data = {
        name: form.name.trim(),
        brand: form.brand.trim(),
        mpn: form.mpn.trim(),
        description: form.description.trim(),
        line: form.line,
        generation: form.generation,
        formFactor: form.formFactor,
        capacity,
        capacityLabel: isStorage(form) && capacity >= 1000 ? `${capacity / 1000}TB` : `${capacity}GB`,   // derived
        speed,
        speedLabel: isStorage(form) ? `${speed} MB/s read` : `${speed} MT/s`,             // derived
        cas: form.cas,
        timings: form.timings,
        voltage: form.voltage,
        ecc: Boolean(form.ecc),
        condition: form.condition,
        warranty: form.warranty,
        price: Number(form.price),
        // Blank means "use the store's standard flat rate" — sent as null so an
        // existing override is cleared rather than left behind.
        shippingPrice: form.shippingPrice === '' || form.shippingPrice === null
          ? null
          : Number(form.shippingPrice),
        // Blank "Made in" is stored as unknown, not as an empty code.
        countryOfOrigin: form.countryOfOrigin || null,
        hsCode: form.hsCode || null,
        featured: Boolean(form.featured),
        images: form.images,
      };
      if (!isEdit) {
        data.slug = makeSlug(form.name);
        data.sku = makeSku(form.name);
        data.stockQuantity = Number(form.stockQuantity);
      } else if (openedStock.current === null || Number(form.stockQuantity) !== openedStock.current) {
        data.stockQuantity = Number(form.stockQuantity);
        if (openedStock.current !== null) data.expectedStockQuantity = openedStock.current;
      }
      const result = isEdit
        ? await adminApi.updateProduct(form._id, data)
        : await adminApi.createProduct(data);
      toast.success(isEdit ? 'Product updated' : 'Product created');
      onSave(result.data.product);
    } catch (err) {
      const details = err.response?.data?.details;
      if (details) details.forEach(d => toast.error(d.message));
      else if (err.response?.status === 409 && Number.isInteger(err.response.data?.currentStock)) {
        // Stock moved since this form was opened (a sale). Nothing was overwritten. The form may be a snapshot from the product list, so closing and reopening
        // it would not fetch anything: take the current number as the new baseline instead, and the same form saves once the quantity has been checked.
        openedStock.current = err.response.data.currentStock;
        toast.error(err.response.data.error);
      } else toast.error(err.response?.data?.error || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const formFactors = formFactorsForLine(form.line);

  return (
    <AdminSheet titleId="product-sheet-title" title={isEdit ? 'Edit product' : 'New product'} onClose={onClose} closeLabel="Close product editor" wide>
      <div>
        <form onSubmit={handleSubmit} className="space-y-5">

          {/* PRODUCT */}
          <div>
            <div className="text-[11px] uppercase tracking-widest text-neutral-500 mb-2">Product</div>
            <div className="grid md:grid-cols-2 gap-3">
              <Field label="Product name" required className="md:col-span-2">
                <input className="input" value={form.name} onChange={e => setField('name', e.target.value)} required autoFocus placeholder="e.g. Samsung 64GB DDR4-3200 ECC RDIMM" />
              </Field>
              <Field label="Manufacturer / brand">
                <input className="input" value={form.brand} onChange={e => setField('brand', e.target.value)} placeholder="e.g. Samsung" />
              </Field>
              <Field label="Manufacturer part number">
                <input className="input" value={form.mpn} onChange={e => setField('mpn', e.target.value)} placeholder="e.g. M386A8K40DM2-CWE" />
              </Field>
              <Field label="Description" className="md:col-span-2">
                <textarea className="input min-h-20 resize-y" value={form.description} onChange={e => setField('description', e.target.value)} placeholder="Describe the exact module, condition, and what is included." />
              </Field>
              <Field label="Images" className="md:col-span-2">
                <ImageUploader images={form.images || []} onChange={imgs => setField('images', imgs)} onFiles={readPhotos} />
              </Field>
            </div>
          </div>

          {/* MEMORY SPECS */}
          <div>
            <div className="text-[11px] uppercase tracking-widest text-neutral-500 mb-2">Memory specifications</div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <Field label="Line">
                <select className="input" value={form.line} onChange={e => handleLineChange(e.target.value)}>
                  <option>Server</option>
                  <option>Desktop</option>
                  <option>Laptop</option>
                </select>
              </Field>
              <Field label="Generation">
                <select className="input" value={form.generation} onChange={e => handleGenerationChange(e.target.value)}>
                  <option>DDR4</option>
                  <option>DDR5</option>
                  <option value="NVMe">NVMe (SSD card)</option>
                </select>
              </Field>
              <Field label="Form factor">
                <select className="input" value={form.formFactor} onChange={e => setField('formFactor', e.target.value)}>
                  {formFactors.filter(ff => (ff === 'PCIe AIC') === isStorage(form)).map(ff => <option key={ff}>{ff}</option>)}
                </select>
              </Field>
              <Field label="Capacity (GB)">
                <input type="number" className="input" value={form.capacity} onChange={e => setField('capacity', e.target.value)} placeholder="16" />
              </Field>
              <Field label={isStorage(form) ? "Read speed (MB/s)" : "Speed (MT/s)"}>
                <input type="number" className="input" value={form.speed} onChange={e => setField('speed', e.target.value)} placeholder="3200" />
              </Field>
              <Field label="CAS latency">
                <input className="input" value={form.cas} onChange={e => setField('cas', e.target.value)} placeholder="CL16" />
              </Field>
              <Field label="Timings">
                <input className="input" value={form.timings} onChange={e => setField('timings', e.target.value)} placeholder="16-18-18-38" />
              </Field>
              <Field label="Voltage">
                <input className="input" value={form.voltage} onChange={e => setField('voltage', e.target.value)} placeholder="1.35V" />
              </Field>
              <Field label="ECC">
                <select className="input" value={form.ecc ? 'yes' : 'no'} onChange={e => setField('ecc', e.target.value === 'yes')}>
                  <option value="yes">Yes</option>
                  <option value="no">No</option>
                </select>
              </Field>
            </div>
          </div>

          {/* CONDITION + PRICING (side by side) */}
          <div className="grid md:grid-cols-2 gap-5">
            <div>
              <div className="text-[11px] uppercase tracking-widest text-neutral-500 mb-2">Condition</div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Condition">
                  <select className="input" value={form.condition} onChange={e => setField('condition', e.target.value)}>
                    <option>New</option>
                    <option>Open Box — Tested</option>
                    <option>Refurbished — Tested</option>
                    <option>Used</option>
                  </select>
                </Field>
                <Field label="Warranty">
                  <input className="input" value={form.warranty} onChange={e => setField('warranty', e.target.value)} placeholder="90 Days" />
                </Field>
              </div>
            </div>
            <div>
              <div className="text-[11px] uppercase tracking-widest text-neutral-500 mb-2">Pricing &amp; inventory</div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Price (CAD)" required>
                  <input type="number" step="0.01" className="input" value={form.price} onChange={e => setField('price', e.target.value)} required placeholder="129.99" />
                </Field>
                <Field label="Stock quantity" required>
                  <input type="number" className="input" value={form.stockQuantity} onChange={e => setField('stockQuantity', e.target.value)} required placeholder="10" />
                </Field>
                <Field label="Made in (from the label)">
                  <select className="input" value={form.countryOfOrigin || ''} onChange={e => setField('countryOfOrigin', e.target.value)} data-testid="product-country-of-origin">
                    <option value="">Not set (needed for US orders)</option>
                    {[...MADE_IN_COUNTRIES, ...(form.countryOfOrigin && !MADE_IN_COUNTRIES.some(([code]) => code === form.countryOfOrigin) ? [[form.countryOfOrigin, countryName(form.countryOfOrigin) || form.countryOfOrigin]] : [])]
                      .map(([code, name]) => <option key={code} value={code}>{name}</option>)}
                  </select>
                  <MadeInNote note={madeInNote} current={form.countryOfOrigin} onUse={code => setField('countryOfOrigin', code)} />
                  {(form.images || []).length > 0 && madeInNote?.status !== 'reading' && (
                    <button
                      type="button"
                      className="mt-1.5 text-[12px] underline text-neutral-500 hover:text-neutral-300"
                      onClick={() => readPhotos(form.images.map(img => imageUrl(img, { width: 2000 })))}
                      data-testid="made-in-read-photos"
                    >
                      Read it from the photos
                    </button>
                  )}
                </Field>
                <Field label="HS code (customs)">
                  <input className="input" value={form.hsCode ?? ''} onChange={e => setField('hsCode', e.target.value)} placeholder="8473.30 (memory modules)" data-testid="product-hs-code" />
                </Field>
                <Field label="Home page">
                  <label className="flex items-center gap-2 text-[14px] cursor-pointer py-2">
                    <input type="checkbox" checked={Boolean(form.featured)} onChange={e => setField('featured', e.target.checked)} data-testid="product-featured" />
                    Feature on the home page (replaces the current one)
                  </label>
                </Field>
                <Field label="Shipping override (CAD)">
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    className="input"
                    value={form.shippingPrice ?? ''}
                    onChange={e => setField('shippingPrice', e.target.value)}
                    placeholder="Blank = $14, or $25 for 3+ sticks"
                    data-testid="product-shipping-price"
                  />
                </Field>
              </div>
            </div>
          </div>

          {/* On a phone the buttons stay at the bottom of the screen while the form scrolls */}
          <div className="sticky bottom-[calc(-1rem-env(safe-area-inset-bottom,0px))] -mx-4 -mb-4 flex gap-3 border-t bg-[var(--bg)] px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] md:static md:m-0 md:border-0 md:bg-transparent md:p-0 md:pt-1" style={{ borderColor: 'var(--border-strong)' }}>
            <button type="button" onClick={onClose} className="btn-secondary min-h-11 flex-1">Cancel</button>
            <button type="submit" disabled={saving} className="btn-primary min-h-11 flex-1 flex items-center justify-center gap-2">
              {saving && <Loader2 size={14} className="animate-spin" />}
              {isEdit ? 'Save changes' : 'Create product'}
            </button>
          </div>
        </form>
      </div>
    </AdminSheet>
  );
}

// One product as a card on a phone: tap it to edit; the two buttons under it are the things you do without opening it.
function ProductCard({ product, busy, onEdit, onToggle }) {
  const out = product.stockQuantity === 0;
  const stockTone = out ? 'text-red-500' : product.stock === 'low' ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400';
  return (
    <li className="admin-card !p-0 overflow-hidden" data-testid="product-card">
      <button type="button" onClick={onEdit} className="flex w-full items-center gap-3 p-3.5 text-left" aria-label={`Edit ${product.name}`}>
        <div className="h-14 w-14 shrink-0 overflow-hidden rounded-lg bg-white/5">
          {product.images?.[0]
            ? <img src={imageUrl(product.images[0])} alt="" className="h-full w-full object-cover" />
            : <div className="flex h-full w-full items-center justify-center text-neutral-600"><ImageIcon size={16} /></div>}
        </div>
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 text-[14px] font-medium leading-snug">{product.name}</div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
            <span className="mono text-[13px] font-semibold">{formatStorePrice(product.price)}</span>
            <span className={`font-medium ${stockTone}`}>{out ? 'Out of stock' : `${product.stockQuantity} in stock`}</span>
            {!product.isActive && <span className="pill text-[10px] py-0.5 text-neutral-500">Inactive</span>}
          </div>
        </div>
        <ChevronRight size={16} className="shrink-0 text-neutral-500" aria-hidden="true" />
      </button>
      <div className="flex gap-2 border-t px-3.5 py-2.5" style={{ borderColor: 'var(--border)' }}>
        <Link to={`/shop/${product.slug}`} className="btn-secondary min-h-11 flex-1 !px-3 text-[13px]">View in store</Link>
        <button type="button" onClick={onToggle} disabled={busy} className={`min-h-11 flex-1 !px-3 text-[13px] ${product.isActive ? 'btn-danger' : 'btn-secondary'}`} data-testid="product-card-toggle">
          {busy ? <Loader2 size={14} className="animate-spin" /> : product.isActive ? 'Deactivate' : 'Reactivate'}
        </button>
      </div>
    </li>
  );
}

export default function AdminProducts() {
  const [products, setProducts] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, total: 0, pages: 1 });
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [modalProduct, setModalProduct] = useState(null); // null = closed, {} = new, {...} = edit
  const [modalOpen, setModalOpen] = useState(false);
  const [deletingId, setDeletingId] = useState(null);

  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const requestedStock = searchParams.get('stock');
  const stockFilter = ['in', 'low', 'out'].includes(requestedStock) ? requestedStock : '';

  // Quick actions via URL params:
  //  ?new=1        → open the Add modal
  //  ?edit=<id>    → open the Edit modal for that product (used by the
  //                  "Edit this product" button on the public store page)
  useEffect(() => {
    if (searchParams.get('new') === '1') {
      setModalProduct({});
      setModalOpen(true);
      setSearchParams({}, { replace: true });
      return;
    }
    const editId = searchParams.get('edit');
    if (editId) {
      adminApi.getProduct(editId)
        .then(({ data }) => {
          setModalProduct(data.product);
          setModalOpen(true);
        })
        .catch(() => toast.error('Could not load that product'))
        .finally(() => setSearchParams({}, { replace: true }));
    }
  }, [searchParams]);

  const load = (p = page, stock = stockFilter) => {
    setLoading(true);
    adminApi.listProducts({
      page: p,
      limit: 15,
      stock: stock || undefined,
    })
      .then(({ data }) => {
        setProducts(data.products);
        setPagination(data.pagination);
      })
      .catch(() => toast.error('Failed to load products'))
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, [page, stockFilter]);

  // /admin/products#wholesale (the public wholesale page's "Manage" link) opens at the lots.
  useEffect(() => {
    if (location.hash === '#wholesale') document.getElementById('wholesale')?.scrollIntoView();
  }, [location.hash]);

  const handleSave = (product) => {
    setModalOpen(false);
    load();
  };

  // Shows (reactivate) or hides (deactivate) a product on the store. Returns true when it worked.
  const setActive = async (product, nextActive) => {
    setDeletingId(product._id);
    try {
      if (nextActive) await adminApi.updateProduct(product._id, { isActive: true });
      else await adminApi.deleteProduct(product._id);
      load();
      return true;
    } catch {
      toast.error(`Failed to ${nextActive ? 'reactivate' : 'deactivate'} product`);
      return false;
    } finally {
      setDeletingId(null);
    }
  };

  // The table (tablet and desktop) asks first.
  const handleStatusChange = async (product) => {
    const nextActive = !product.isActive;
    if (!confirm(`${nextActive ? 'Reactivate' : 'Deactivate'} this product?`)) return;
    if (await setActive(product, nextActive)) toast.success(`Product ${nextActive ? 'reactivated' : 'deactivated'}`);
  };

  // The phone cards act at once and offer Undo instead of a dialog (hiding a product is always reversible).
  const quickToggle = async (product) => {
    const nextActive = !product.isActive;
    if (!(await setActive(product, nextActive))) return;
    toast(`${nextActive ? 'Reactivated' : 'Deactivated'} ${product.name.slice(0, 40)}`, {
      duration: 8000,
      action: { label: 'Undo', onClick: () => setActive(product, !nextActive) },
    });
  };

  return (
    <AppLayout requireAdmin>
      <div className="p-4 md:p-8">
        <div className="flex items-start justify-between gap-3 mb-4 md:mb-6">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Products</h1>
            <p className="text-neutral-500 text-[13px] mt-0.5">{pagination.total} retail products · wholesale lots below</p>
          </div>
          <button
            onClick={() => { setModalProduct({}); setModalOpen(true); }}
            className="btn-primary min-h-11 flex shrink-0 items-center gap-2 !px-4 md:!px-[1.4rem]"
            aria-label="Add product"
          >
            <Plus size={14} />
            <span className="hidden sm:inline">Add product</span><span className="sm:hidden">Add</span>
          </button>
        </div>

        {stockFilter && (
          <div className="mb-4 flex items-center gap-2 text-[12px] text-amber-300">
            Showing {stockFilter} stock products
            <Link to="/admin/products" className="text-neutral-400 hover:text-white underline">
              Clear filter
            </Link>
          </div>
        )}

        {/* Phone: cards. The whole card opens the editor. */}
        <ul className="space-y-2.5 md:hidden" data-testid="products-cards">
          {loading && products.length === 0 ? (
            <li className="glass rounded-2xl p-8 text-center text-neutral-500"><Loader2 size={16} className="animate-spin inline mr-2" />Loading…</li>
          ) : products.length === 0 ? (
            <li className="glass rounded-2xl p-8 text-center text-neutral-500">No products found</li>
          ) : products.map((p) => (
            <ProductCard key={p._id} product={p} busy={deletingId === p._id} onEdit={() => { setModalProduct(p); setModalOpen(true); }} onToggle={() => quickToggle(p)} />
          ))}
        </ul>

        {/* Tablet and desktop: the table */}
        <div className="glass rounded-2xl overflow-hidden hidden md:block">
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="text-neutral-500 text-[11px] uppercase tracking-widest border-b border-white/5">
                  <th className="text-left p-4 font-normal">Product</th>
                  <th className="text-left p-4 font-normal">SKU</th>
                  <th className="text-left p-4 font-normal">Gen</th>
                  <th className="text-right p-4 font-normal">Price (CAD)</th>
                  <th className="text-right p-4 font-normal">Stock</th>
                  <th className="text-center p-4 font-normal">Status</th>
                  <th className="text-right p-4 font-normal">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {loading ? (
                  <tr>
                    <td colSpan={7} className="p-8 text-center text-neutral-500">
                      <Loader2 size={16} className="animate-spin inline mr-2" />
                      Loading…
                    </td>
                  </tr>
                ) : products.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="p-8 text-center text-neutral-500">No products found</td>
                  </tr>
                ) : (
                  products.map((p) => (
                    <tr key={p._id} className="hover:bg-white/2 transition-colors">
                      <td className="p-4">
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 rounded-lg overflow-hidden bg-white/5 shrink-0">
                            {p.images?.[0] ? (
                              <img src={imageUrl(p.images[0])} alt="" className="w-full h-full object-cover" />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center text-neutral-600">
                                <ImageIcon size={14} />
                              </div>
                            )}
                          </div>
                          <div>
                            <div className="font-medium line-clamp-1">{p.name}</div>
                            <div className="mono text-[10px] text-neutral-500">{p.slug}</div>
                          </div>
                        </div>
                      </td>
                      <td className="p-4 mono text-[11px] text-neutral-400">{p.sku}</td>
                      <td className="p-4">
                        <span className="pill pill-blue text-[10px] py-0.5">{p.generation}</span>
                      </td>
                      <td className="p-4 text-right mono">{formatStorePrice(p.price)}</td>
                      <td className="p-4 text-right">
                        <span className={`font-medium ${p.stockQuantity === 0 ? 'text-red-400' : p.stock === 'low' ? 'text-amber-400' : 'text-emerald-400'}`}>
                          {p.stockQuantity}
                        </span>
                      </td>
                      <td className="p-4 text-center">
                        {p.isActive ? (
                          <span className="pill pill-accent text-[10px] py-0.5">Active</span>
                        ) : (
                          <span className="pill text-[10px] py-0.5 text-neutral-500">Inactive</span>
                        )}
                      </td>
                      <td className="p-4 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Link
                            to={`/shop/${p.slug}`}
                            target="_blank"
                            className="p-1.5 rounded-lg text-neutral-500 hover:text-white hover:bg-white/5 transition-colors"
                            title="View on store"
                          >
                            <ChevronRight size={13} />
                          </Link>
                          <button
                            onClick={() => { setModalProduct(p); setModalOpen(true); }}
                            className="p-1.5 rounded-lg text-neutral-500 hover:text-white hover:bg-white/5 transition-colors"
                            title="Edit product"
                          >
                            <Pencil size={13} />
                          </button>
                          <button
                            onClick={() => handleStatusChange(p)}
                            disabled={deletingId === p._id}
                            className={`p-1.5 rounded-lg text-neutral-500 transition-colors ${
                              p.isActive
                                ? 'hover:text-red-400 hover:bg-red-500/10'
                                : 'hover:text-emerald-400 hover:bg-emerald-500/10'
                            }`}
                            title={p.isActive ? 'Deactivate' : 'Reactivate'}
                          >
                            {deletingId === p._id
                              ? <Loader2 size={13} className="animate-spin" />
                              : p.isActive ? <Trash2 size={13} /> : <Check size={13} />}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          {pagination.pages > 1 && (
            <div className="flex items-center justify-between p-4 border-t border-white/5 text-[13px]">
              <span className="text-neutral-500">
                Page {pagination.page} of {pagination.pages}
              </span>
              <div className="flex gap-2">
                <button
                  onClick={() => setPage(p => Math.max(1, p - 1))}
                  disabled={page <= 1}
                  className="btn-ghost py-1.5 px-3 flex items-center gap-1 min-h-11"
                >
                  <ChevronLeft size={13} /> Prev
                </button>
                <button
                  onClick={() => setPage(p => Math.min(pagination.pages, p + 1))}
                  disabled={page >= pagination.pages}
                  className="btn-ghost py-1.5 px-3 flex items-center gap-1 min-h-11"
                >
                  Next <ChevronRight size={13} />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <WholesaleLotsSection />

      {modalOpen && (
        <ProductModal
          product={modalProduct}
          onClose={() => setModalOpen(false)}
          onSave={handleSave}
        />
      )}
    </AppLayout>
  );
}
