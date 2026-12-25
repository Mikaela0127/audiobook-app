// A book's cover: its picture when it has one, else one made from the title, as an old
// binding: the title set in a serif on a colour taken from it, over a field of thin lines.
import { useEffect, useMemo, useState } from "react";
import { Image, Platform, StyleSheet, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { localCover } from "./covers";
import { useFont } from "./fontStore";
import { Icon } from "./icon";
import { COVER_ACROSS, coverColour, coverMeasures, coverTitle } from "./shelf";
import { coverVersion } from "./shelfdata";
import { localLibrary } from "./store";
import { radius, useTheme } from "./theme";
import { COVER_INK, COVER_LINE } from "./tokens";

export const COVER_RATIO = 1.4; // height to width

/** The picture the shelf keeps on the phone for a book, if it has one. */
export function useCover(id: string | null): string | undefined {
  const [cover, setCover] = useState<{ id: string; uri: string } | null>(null);
  useEffect(() => {
    if (!id) return;
    let live = true;
    localLibrary().then(
      (books) => {
        const summary = books?.find((b) => b.id === id);
        const uri = summary ? localCover(id, coverVersion(summary)) : null;
        if (live) setCover(uri ? { id, uri } : null);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [id]);
  return cover?.id === id ? cover?.uri : undefined;
}

export function Cover({
  title,
  uri,
  width,
  dot,
  check,
}: {
  title: string;
  uri?: string;
  width: number;
  /** New audio since the book was last opened. */
  dot?: boolean;
  /** Selecting, and whether this one is selected. */
  check?: boolean;
}) {
  const { color } = useTheme();
  const height = Math.round(width * COVER_RATIO);
  return (
    <View
      style={[styles.cover, { width, height, backgroundColor: coverColour(title) }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {uri ? (
        <Image source={{ uri }} style={StyleSheet.absoluteFill} resizeMode="cover" accessibilityIgnoresInvertColors />
      ) : (
        <Made title={title} width={width} height={height} />
      )}
      {dot ? <View style={[styles.dot, { backgroundColor: color.accent, borderColor: color.surface }]} /> : null}
      {check !== undefined ? (
        <View style={[styles.check, { backgroundColor: check ? color.accent : color.surface }]}>
          <Icon name={check ? "check" : "off"} colour={check ? color.onAccent : color.muted} size={check ? 16 : 22} weight={check ? 2.6 : 1.8} />
        </View>
      ) : null}
    </View>
  );
}

function Made({ title, width, height }: { title: string; width: number; height: number }) {
  const { family } = useFont("serif"); // iOS brings its own; until it is loaded, the system's sans
  const set = useMemo(() => coverTitle(title), [title]);
  const { size, lineHeight, pad, lines } = useMemo(() => coverMeasures(set, width, height), [set, width, height]);
  const field = Math.ceil((lines.at(-1) ?? 0) + 0.5);
  const face = {
    color: COVER_INK,
    fontFamily: family,
    // The serif iOS brings has one weight; the systems' own fonts have a bold.
    fontWeight: Platform.OS === "ios" && family ? undefined : ("700" as const),
    fontSize: size,
    lineHeight,
  };
  return (
    <>
      {lines.length > 0 ? (
        <Svg width={width} height={field} style={styles.field}>
          <Path d={lines.map((y) => `M0 ${field - y}H${width}`).join("")} stroke={COVER_LINE} strokeWidth={1} />
        </Svg>
      ) : null}
      {set.way === "down" ? (
        <View style={[styles.down, { padding: pad, gap: Math.round(size * 0.25) }]}>
          {set.columns.map((column, i) => (
            <Text key={i} allowFontScaling={false} style={[face, styles.column]}>
              {Array.from(column).join("\n")}
            </Text>
          ))}
        </View>
      ) : (
        <Text allowFontScaling={false} numberOfLines={COVER_ACROSS} style={[face, { padding: pad }]}>
          {set.text}
        </Text>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  cover: { borderRadius: radius.icon, overflow: "hidden" },
  field: { position: "absolute", left: 0, bottom: 0 },
  down: { flexDirection: "row-reverse", alignItems: "flex-start" }, // the first column at the right
  column: { textAlign: "center" },
  dot: { position: "absolute", top: 5, left: 5, width: 11, height: 11, borderRadius: 6, borderWidth: 1.5 },
  // At the left: a title in columns starts at the right.
  check: { position: "absolute", bottom: 5, left: 5, width: 24, height: 24, alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
});
