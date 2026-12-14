import { useEffect, useMemo, useState } from 'react';
import { parseCatalogEpisodeLabel, recoverCatalogEpisodeHeading } from '../../lib/catalog';

export function useCatalogHeading(title?: string, catalogTitle?: string): string | undefined {
  const [recovered, setRecovered] = useState<{ label: string; heading: string } | null>(null);
  const episode = useMemo(() => {
    if (!title || (catalogTitle && catalogTitle !== title)) return null;
    return parseCatalogEpisodeLabel(title);
  }, [title, catalogTitle]);

  useEffect(() => {
    if (!title || !episode) return;
    let active = true;
    void recoverCatalogEpisodeHeading(episode).then((heading) => {
      if (active && heading) setRecovered({ label: title, heading });
    }).catch(() => {
      // Se o catálogo faltar, o rótulo da sala continua visível.
    });
    return () => { active = false; };
  }, [title, episode]);

  if (episode && recovered && recovered.label === title) return recovered.heading;
  return catalogTitle ?? (episode ? title : undefined);
}
