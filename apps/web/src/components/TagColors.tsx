import { createContext, type ReactNode, useContext, useMemo } from 'react';
import { assignTagColors, type TagColor, tagColor } from '../styles/theme.js';

const TagColorsContext = createContext<(tag: string) => TagColor>(tagColor);

/** Gives the tags below their colours, worked out over every tag in `tags` at once. */
export function TagColorsProvider({
  tags,
  children,
}: {
  tags: readonly string[];
  children: ReactNode;
}) {
  const colorOf = useMemo(() => {
    const colors = assignTagColors(tags);
    return (tag: string) => colors.get(tag.toLocaleLowerCase()) ?? tagColor(tag);
  }, [tags]);
  return <TagColorsContext.Provider value={colorOf}>{children}</TagColorsContext.Provider>;
}

export function useTagColor(): (tag: string) => TagColor {
  return useContext(TagColorsContext);
}
