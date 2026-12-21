import { useEffect, useState } from "react";
import { Inbox } from "lucide-react";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import ProductCard from "@/components/ProductCard";
import EmptyState from "@/components/EmptyState";
import { productsApi } from "@/lib/api";
import { fetchAllCatalogProducts, isPublicServerRam, isStorage } from "@/lib/catalog";
import { useSEO } from "@/lib/seo";

export function ShopInventory({ products }) {
  const publicProducts = products.filter(isPublicServerRam);

  return (
    <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4" data-testid="shop-grid">
      {publicProducts.map((p, i) => (
        <ProductCard key={p.slug} p={p} index={i} priority={i < 3} itemListId="shop_inventory" itemListName="Shop inventory" />
      ))}
    </div>
  );
}

export default function Shop() {
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0); // "Try again" after a failed load reads the catalog again

  useSEO({
    title: "Shop Tested DDR4 Server RAM in Canada — Reflexity RAM",
    description: "Shop tested DDR4 ECC RDIMM and LRDIMM server memory in Canada. Search exact part numbers, check condition and warranty, with shipping from Toronto.",
  });

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    setLoading(true);
    setError(null);
    fetchAllCatalogProducts(
      ({ page, limit, signal }) => productsApi.list(
        { page, limit, sort: "createdAt", order: "desc" },
        { signal },
      ),
      { signal: controller.signal },
    )
      .then((catalogProducts) => {
        if (active) setProducts(catalogProducts);
      })
      .catch((requestError) => {
        if (active && requestError?.name !== "AbortError" && requestError?.code !== "ERR_CANCELED") {
          setError("This is usually a slow connection or our server waking up. Try again in a moment.");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [attempt]);

  const publicProducts = products.filter(isPublicServerRam);

  return (
    <>
      <Header />
      <main className="page" data-testid="shop-page">
        <div className="container-tight pt-4 sm:pt-8 pb-4">
          <div className="mb-5 sm:mb-8 pb-4 sm:pb-6 border-b border-white/5">
            <h1 className="text-2xl md:text-3xl font-bold tracking-tight">{publicProducts.some(isStorage) ? "Server RAM & SSDs" : "Server RAM"}</h1>
            <p className="text-[13px] text-neutral-500 mt-1.5">
              {loading ? "Loading…" : `${publicProducts.length} ${publicProducts.length === 1 ? "product" : "products"} available`}
              {" · "}Ships from Toronto across Canada and abroad
            </p>
          </div>

          {loading ? (
            <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4" data-testid="shop-loading">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="box rounded-xl overflow-hidden">
                  <div className="skeleton aspect-[2/1]" />
                  <div className="p-3 sm:p-4 space-y-3">
                    <div className="skeleton h-3 w-1/3" />
                    <div className="skeleton h-4 w-4/5" />
                    <div className="skeleton h-3 w-2/3" />
                  </div>
                </div>
              ))}
            </div>
          ) : error ? (
            <EmptyState
              icon={Inbox}
              title="Could not load products"
              description={error}
              ctaLabel="Try again"
              onCta={() => setAttempt((n) => n + 1)}
              testId="shop-error-state"
              as="h2"
            />
          ) : publicProducts.length === 0 ? (
            <EmptyState
              icon={Inbox}
              title="No server RAM listed right now"
              description="Check back soon or contact us to source a specific part."
              ctaLabel="Email us"
              ctaTo="/support"
              secondaryLabel="Wholesale"
              secondaryTo="/wholesale"
              testId="shop-empty-state"
              as="h2"
            />
          ) : (
            <ShopInventory products={products} />
          )}
        </div>
      </main>
      <Footer />
    </>
  );
}
