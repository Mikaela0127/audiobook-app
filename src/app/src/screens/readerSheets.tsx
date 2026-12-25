// The reader's sheets: contents and bookmarks, the display settings, search. Split from
// Reader.tsx; the text and the listening stay there.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Alert,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { importFont, removeFont, useImportedFonts } from "../fontStore";
import { BUILT_IN_FONTS, FONT_LABELS, FONT_LIMIT, type ImportedFont } from "../fonts";
import { useI18n } from "../i18n";
import {
  brightnessAt,
  brightnessFraction,
  autoStep,
  AWAKE_CHOICES,
  colourLeft,
  contrast,
  chapterPosition,
  excerpt,
  hexColour,
  LOW_CONTRAST,
  MARGIN_LABELS,
  MARGIN_NAMES,
  MODE_LABELS,
  PARAGRAPH_LABELS,
  PARAGRAPH_NAMES,
  READER_MODES,
  READER_THEMES,
  SCRIPTS,
  SEARCH_LIMIT,
  SIZE_MAX,
  SIZE_MIN,
  sizeAt,
  sizeFraction,
  sizeStep,
  SPACING_LABELS,
  SPACING_NAMES,
  TAP_LABELS,
  TAP_MODES,
  THEME_LABELS,
  THEME_NAMES,
  TURN_LABELS,
  TURN_MODES,
  visibleBookmarks,
  type Awake,
  type BookIndex,
  type Bookmark,
  type ReaderPlace,
  type ReaderSettings,
  type SearchHit,
  type SearchResult,
} from "../reader";
import { font, radius, semibold, size, TOUCH } from "../theme";
import type { BookText } from "../types";
import { volumeKeysAvailable } from "../volumeKeys";
import { useLargeText } from "../ui";
import { Chip, Choices, Close, RoundButton, Sheet, Slider, Small, Tabs, ui, useStable, type Look } from "./readerUi";

const ROW = 48; // a chapter in the contents
const ENTRY = 60; // a bookmark, a search result: at least this tall
const TEXT_SWATCHES = ["#000000", "#2b2b2b", "#5b4636", "#253826", "#c9c9d1", "#ffffff"];
const BACKGROUND_SWATCHES = ["#ffffff", "#faf6ee", "#f4ecd8", "#cfe6cf", "#1e2a36", "#000000"];
type DisplayTab = "text" | "colours" | "page";
export type Found = { query: string; result: SearchResult };

// --- sheets ----------------------------------------------------------------------------------

type ContentsProps = {
  look: Look;
  text: BookText;
  index: BookIndex;
  current: number; // the chapter on screen
  marks: Bookmark[];
  nameOf: (chapter: number) => string;
  showText: (text: string) => string; // the book's text as shown
  hasAudio: (chapter: number) => boolean;
  onListen: ((chapter: number) => void) | null; // listen from a chapter's start
  onGo: (place: ReaderPlace) => void;
  onRemove: (mark: Bookmark) => void;
  onClose: () => void;
};

/** The chapters, opened at the one on screen, and in a second tab the bookmarks. */
export function ContentsSheet(props: ContentsProps) {
  const { look, text, index, current, marks, nameOf, showText, hasAudio, onListen, onGo, onRemove, onClose } = props;
  const { t, lang } = useI18n();
  const { height } = useWindowDimensions();
  const [tab, setTab] = useState<"contents" | "bookmarks">("contents");
  // The same height for both tabs: a whole number of chapter rows.
  const rows = Math.max(3, Math.floor((height * 0.6) / ROW));
  const at = Math.max(0, chapterPosition(index, current));
  const listed = useMemo(() => visibleBookmarks(marks, index), [marks, index]);
  const paragraphOf = (mark: Bookmark) =>
    text.chapters[chapterPosition(index, mark.chapter)]?.paragraphs[mark.paragraph] ?? "";
  return (
    <Sheet look={look} onClose={onClose}>
      <View style={ui.sheetHead}>
        <View style={ui.grow}>
          <Tabs
            look={look}
            value={tab}
            onChange={setTab}
            items={[
              { key: "contents", label: t("readContents") },
              { key: "bookmarks", label: t("readBookmarks") },
            ]}
          />
        </View>
        <Close look={look} onClose={onClose} />
      </View>
      {tab === "contents" ? (
        <FlatList
          style={{ flexGrow: 0, height: rows * ROW }}
          data={text.chapters}
          keyExtractor={(_c, i) => String(i)}
          getItemLayout={(_data, i) => ({ length: ROW, offset: ROW * i, index: i })}
          // Opens with the chapter on screen two rows down, but never scrolled past the end.
          initialScrollIndex={Math.max(0, Math.min(at - 2, text.chapters.length - rows))}
          renderItem={({ item: c }) => {
            const on = c.index === current;
            const audio = hasAudio(c.index);
            return (
              // The two buttons lie side by side: one inside the other is out of VoiceOver's reach.
              <View style={[styles.row, audio && styles.rowAudio, { borderBottomColor: look.rule }, on && { backgroundColor: look.wash }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  onPress={() => onGo({ chapter: c.index, paragraph: 0, offset: 0 })}
                  style={({ pressed }) => [styles.rowGo, pressed && !on && { backgroundColor: look.wash }]}
                >
                  <Text
                    numberOfLines={1}
                    maxFontSizeMultiplier={1.6} // the rows have one height
                    style={[styles.rowName, { color: on ? look.accent : look.ink }, on && ui.strong]}
                  >
                    {nameOf(c.index)}
                  </Text>
                </Pressable>
                {audio && onListen ? (
                  <RoundButton
                    look={look}
                    icon="listen"
                    drawn={20}
                    colour={look.accent}
                    label={`${nameOf(c.index)}: ${t("listenFromChapter")}`}
                    onPress={() => onListen(c.index)}
                  />
                ) : audio ? (
                  <Small look={look} lines={1} cap={1.6}>
                    {t("readHasAudio")}
                  </Small>
                ) : null}
              </View>
            );
          }}
        />
      ) : (
        <FlatList
          style={{ flexGrow: 0, height: rows * ROW }}
          data={listed}
          keyExtractor={(b) => `${b.chapter}:${b.paragraph}`}
          ListEmptyComponent={<Small look={look} style={styles.empty}>{t("readNoBookmarks")}</Small>}
          renderItem={({ item: b }) => (
            <View style={[styles.entry, { borderBottomColor: look.rule }]}>
              <Pressable
                accessibilityRole="button"
                onPress={() => onGo({ chapter: b.chapter, paragraph: b.paragraph, offset: 0 })}
                style={({ pressed }) => [styles.entryText, pressed && ui.pressed]}
              >
                <Small look={look} lines={1}>
                  {nameOf(b.chapter)} · {new Date(b.created).toLocaleDateString(lang)}
                </Small>
                <Text numberOfLines={1} style={[styles.quote, { color: look.ink }]}>
                  {excerpt(showText(paragraphOf(b)))}
                </Text>
              </Pressable>
              <RoundButton look={look} icon="close" drawn={18} colour={look.muted} label={t("readBookmarkRemove")} onPress={() => onRemove(b)} />
            </View>
          )}
        />
      )}
    </Sheet>
  );
}

type DisplayProps = {
  look: Look;
  settings: ReaderSettings;
  night: boolean; // night now (by the switch, or by the system when following it)
  playing: boolean; // the player plays this book: auto page turn waits
  onChange: (change: Partial<ReaderSettings>) => void;
  onBrightnessDrag: (brightness: number | null) => void; // while its slider is dragged; null: let go
  onOwnBrightness: () => void; // the reader's own brightness switched on
  onClose: () => void;
};

const DISPLAY_TABS: DisplayTab[] = ["text", "colours", "page"];
const TAB_LABELS: Record<DisplayTab, string> = { text: "readTabText", colours: "readTabColours", page: "readTabPage" };

/**
 * How the text is shown, in three tabs (text, colours, the page), so the sheet stays low
 * and the page behind it shows each change at once.
 */
export function DisplaySheet(props: DisplayProps) {
  const { look, settings, night, playing, onChange, onBrightnessDrag, onOwnBrightness, onClose } = props;
  const { t } = useI18n();
  const [tab, setTab] = useState<DisplayTab>("text");
  return (
    <Sheet look={look} onClose={onClose}>
      <View style={ui.sheetHead}>
        <View style={ui.grow}>
          <Tabs look={look} value={tab} onChange={setTab} items={DISPLAY_TABS.map((key) => ({ key, label: t(TAB_LABELS[key]) }))} />
        </View>
        <Close look={look} onClose={onClose} />
      </View>
      <ScrollView style={styles.sheetBody} contentContainerStyle={styles.sheetList} keyboardShouldPersistTaps="handled">
        {tab === "text" ? <TextSettings look={look} settings={settings} onChange={onChange} /> : null}
        {tab === "colours" ? (
          <>
            <ColourSettings look={look} settings={settings} night={night} onChange={onChange} />
            <BrightnessSetting
              look={look}
              brightness={settings.brightness}
              onChange={onChange}
              onDrag={onBrightnessDrag}
              onOwn={onOwnBrightness}
            />
          </>
        ) : null}
        {tab === "page" ? (
          <PageSettings look={look} settings={settings} playing={playing} onChange={onChange} />
        ) : null}
      </ScrollView>
    </Sheet>
  );
}

type SettingsProps = { look: Look; settings: ReaderSettings; onChange: (change: Partial<ReaderSettings>) => void };

function TextSettings({ look, settings, onChange }: SettingsProps) {
  const { t } = useI18n();
  return (
    <>
      <SizeSetting look={look} size={settings.size} onChange={onChange} />
      <Setting look={look} label={t("readLineSpacing")}>
        <Choices
          look={look}
          about={t("readLineSpacing")}
          items={SPACING_NAMES.map((s) => ({ key: s, label: t(SPACING_LABELS[s]) }))}
          value={settings.spacing}
          onChange={(spacing) => onChange({ spacing })}
        />
      </Setting>
      <Setting look={look} label={t("readParaSpacing")}>
        <Choices
          look={look}
          about={t("readParaSpacing")}
          items={PARAGRAPH_NAMES.map((p) => ({ key: p, label: t(PARAGRAPH_LABELS[p]) }))}
          value={settings.paragraph}
          onChange={(paragraph) => onChange({ paragraph })}
        />
      </Setting>
      <Setting look={look} label={t("readMargins")}>
        <Choices
          look={look}
          about={t("readMargins")}
          items={MARGIN_NAMES.map((m) => ({ key: m, label: t(MARGIN_LABELS[m]) }))}
          value={settings.margin}
          onChange={(margin) => onChange({ margin })}
        />
      </Setting>
      <SwitchRow look={look} label={t("readIndent")} value={settings.indent} onChange={(indent) => onChange({ indent })} />
      <FontSetting look={look} font={settings.font} onChange={onChange} />
      <Setting look={look} label={t("readScript")}>
        <Choices
          look={look}
          about={t("readScript")}
          items={SCRIPTS.map((s) => ({ key: s, label: t(s === "original" ? "readScriptOriginal" : "readScriptTraditional") }))}
          value={settings.script}
          onChange={(script) => onChange({ script })}
        />
      </Setting>
      {settings.script === "traditional" ? (
        <Small look={look}>{t("readScriptHint")}</Small>
      ) : null}
    </>
  );
}

/**
 * The font of the page's text: the system's sans and serif, the bundled kai, and fonts
 * imported from the phone (each can be removed again; the reader then goes back to sans).
 */
function FontSetting({ look, font, onChange }: { look: Look; font: string; onChange: SettingsProps["onChange"] }) {
  const { t } = useI18n();
  const fonts = useImportedFonts();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  const pick = async () => {
    setMessage("");
    setBusy(true);
    try {
      const result = await importFont();
      if (!live.current || !result) return;
      if (result.ok) onChange({ font: result.font.id });
      else setMessage(t(result.error, { n: FONT_LIMIT }));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const remove = (f: ImportedFont) =>
    Alert.alert(t("readFontRemoveTitle"), t("readFontRemoveAsk", { name: f.name }), [
      { text: t("cancel"), style: "cancel" },
      {
        text: t("readFontRemoveOk"),
        style: "destructive",
        onPress: () => {
          if (font === f.id) onChange({ font: "sans" });
          removeFont(f.id).catch(() => {});
        },
      },
    ]);
  return (
    <View style={styles.picker}>
      <Setting look={look} label={t("readFont")}>
        {BUILT_IN_FONTS.map((f) => (
          <Chip key={f} look={look} label={t(FONT_LABELS[f])} on={font === f} onPress={() => onChange({ font: f })} />
        ))}
        {fonts.map((f) => (
          <Chip key={f.id} look={look} label={f.name} on={font === f.id} onPress={() => onChange({ font: f.id })} />
        ))}
      </Setting>
      <Setting look={look} label="">
        <Chip look={look} icon="add" label={t("readFontImport")} disabled={busy} onPress={pick} />
        {fonts.map((f) => (
          <Chip
            key={f.id}
            look={look}
            label={t("readFontRemove", { name: f.name })}
            shown={f.name}
            icon="trash"
            onPress={() => remove(f)}
          />
        ))}
      </Setting>
      <Small look={look} live warn={message !== ""}>
        {message || t("readFontImportHint")}
      </Small>
    </View>
  );
}

type BrightnessProps = {
  look: Look;
  brightness: number | null;
  onChange: SettingsProps["onChange"];
  onDrag: (brightness: number | null) => void;
  onOwn: () => void;
};

/** The screen's brightness while reading: the system's, or the reader's own on a slider. */
function BrightnessSetting({ look, brightness, onChange, onDrag, onOwn }: BrightnessProps) {
  const { t } = useI18n();
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag ?? brightnessFraction(brightness);
  // The sheet closed during a drag: the brightness goes back to the setting.
  const dragged = useStable(onDrag);
  useEffect(() => () => dragged(null), [dragged]);
  return (
    <View style={styles.picker}>
      <SwitchRow
        look={look}
        label={`${t("readBrightness")}: ${t("readBrightnessSystem")}`}
        value={brightness === null}
        onChange={(system) => (system ? onChange({ brightness: null }) : onOwn())}
      />
      {brightness !== null ? (
        <Slider
          look={look}
          label={t("readBrightnessSlider")}
          text={`${Math.round(brightnessAt(shown) * 100)}%`}
          value={shown}
          step={0.05}
          onDrag={(fraction) => {
            setDrag(fraction);
            onDrag(fraction === null ? null : brightnessAt(fraction));
          }}
          onPick={(fraction) => onChange({ brightness: brightnessAt(fraction) })}
        />
      ) : null}
    </View>
  );
}

/**
 * The text size: a slider through the whole range, applied when it is let go (each size
 * lays the text out again), and a step either way for a fine change.
 */
function SizeSetting({ look, size, onChange }: { look: Look; size: number; onChange: SettingsProps["onChange"] }) {
  const { t } = useI18n();
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag === null ? Math.round(size) : sizeAt(drag);
  return (
    <View style={styles.picker}>
      <Setting look={look} label={t("readFontSize")}>
        <Chip
          look={look}
          label={t("readSmaller")}
          shown="A−"
          disabled={sizeStep(size, -1) === size}
          onPress={() => onChange({ size: sizeStep(size, -1) })}
          style={styles.step}
        />
        <Text style={[styles.sizeNow, { color: look.ink }]}>{shown}</Text>
        <Chip
          look={look}
          label={t("readLarger")}
          shown="A+"
          disabled={sizeStep(size, 1) === size}
          onPress={() => onChange({ size: sizeStep(size, 1) })}
          style={styles.step}
        />
      </Setting>
      {/* The whole width of the sheet: a size per few pixels of travel. */}
      <Slider
        look={look}
        label={t("readSizeSlider")}
        text={String(shown)}
        value={drag ?? sizeFraction(size)}
        step={1 / (SIZE_MAX - SIZE_MIN)}
        onDrag={setDrag}
        onPick={(fraction) => onChange({ size: sizeAt(fraction) })}
      />
    </View>
  );
}

function ColourSettings({ look, settings, night, onChange }: SettingsProps & { night: boolean }) {
  const { t } = useI18n();
  const custom = settings.theme === "custom";
  const low = contrast(settings.customText, settings.customBackground) < LOW_CONTRAST;
  const themes = [
    ...THEME_NAMES.map((name) => ({ name, ...READER_THEMES[name] })),
    { name: "custom" as const, background: settings.customBackground, text: settings.customText },
  ];
  return (
    <>
      <Setting look={look} label={t("readTheme")}>
        {themes.map(({ name, background, text }) => {
          const on = settings.theme === name;
          // Each choice is a sample of its theme.
          return (
            <Pressable
              key={name}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              hitSlop={{ top: 2, bottom: 2 }}
              onPress={() => onChange({ theme: name })}
              style={[
                styles.chip,
                styles.swatch,
                { backgroundColor: background, borderColor: on ? look.fill : look.edge },
              ]}
            >
              <Text numberOfLines={1} style={[styles.chipText, { fontFamily: look.face, color: text }, on && { fontWeight: semibold(look.face) }]}>
                {t(THEME_LABELS[name])}
              </Text>
            </Pressable>
          );
        })}
      </Setting>
      {custom ? (
        <>
          <ColourPicker
            look={look}
            label={t("readCustomText")}
            value={settings.customText}
            swatches={TEXT_SWATCHES}
            onPick={(customText) => onChange({ customText })}
          />
          <ColourPicker
            look={look}
            label={t("readCustomBackground")}
            value={settings.customBackground}
            swatches={BACKGROUND_SWATCHES}
            onPick={(customBackground) => onChange({ customBackground })}
          />
          {low ? <Small look={look} warn live>{t("readLowContrast")}</Small> : null}
        </>
      ) : null}
      <SwitchRow
        look={look}
        label={t("readNight")}
        value={night}
        disabled={settings.followSystem} // the system decides then
        onChange={(on) => onChange({ night: on })}
      />
      <SwitchRow
        look={look}
        label={t("readFollowSystem")}
        value={settings.followSystem}
        onChange={(followSystem) => onChange({ followSystem })}
      />
    </>
  );
}

type PickerProps = {
  look: Look;
  label: string;
  value: string; // "#rrggbb"
  swatches: string[];
  onPick: (hex: string) => void;
};

/**
 * One of the custom colours: a few to tap, or any typed as hex (taken when typing ends, or
 * when the field goes away first: a tap on Close or another tab does not end the typing).
 */
function ColourPicker({ look, label, value, swatches, onPick }: PickerProps) {
  const { t } = useI18n();
  const [typed, setTyped] = useState(value);
  const [bad, setBad] = useState(false);
  useEffect(() => {
    setTyped(value);
    setBad(false);
  }, [value]);
  const latest = useRef({ typed, value, onPick });
  latest.current = { typed, value, onPick };
  useEffect(
    () => () => {
      const { typed, value, onPick } = latest.current;
      const hex = colourLeft(typed, value);
      if (hex) onPick(hex);
    },
    [],
  );
  const take = () => {
    const hex = hexColour(typed);
    setBad(hex === null);
    if (hex) {
      setTyped(hex);
      onPick(hex);
    }
  };
  return (
    <View style={styles.picker}>
      <Setting look={look} label={label}>
        {swatches.map((c) => (
          <Pressable
            key={c}
            accessibilityRole="button"
            accessibilityLabel={c}
            accessibilityState={{ selected: value === c }}
            onPress={() => onPick(c)}
            hitSlop={7}
            style={[styles.dot, { backgroundColor: c, borderColor: value === c ? look.fill : look.edge }]}
          />
        ))}
        <TextInput
          value={typed}
          onChangeText={setTyped}
          onEndEditing={take}
          accessibilityLabel={`${label}: ${t("readHexLabel")}`}
          placeholder="#rrggbb"
          placeholderTextColor={look.faint}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          maxLength={7}
          selectionColor={look.accent}
          style={[styles.hex, { color: look.ink, borderColor: bad ? look.warn : look.rule, backgroundColor: look.control }]}
        />
      </Setting>
      {bad ? (
        <Small look={look} warn live>
          {t("readHexBad")}
        </Small>
      ) : null}
    </View>
  );
}

const awakeLabel = (t: (key: string, vars?: Record<string, string | number>) => string, a: Awake) =>
  a === "system" ? t("readAwakeSystem") : a === "always" ? t("readAwakeAlways") : t("readAwakeMinutes", { n: a });

function PageSettings({ look, settings, playing, onChange }: SettingsProps & { playing: boolean }) {
  const { t } = useI18n();
  const timed = typeof settings.awake === "number";
  return (
    <>
      <Setting look={look} label={t("readMode")}>
        <Choices
          look={look}
          about={t("readMode")}
          items={READER_MODES.map((m) => ({ key: m, label: t(MODE_LABELS[m]) }))}
          value={settings.mode}
          onChange={(mode) => onChange({ mode })}
        />
      </Setting>
      <Setting look={look} label={t("readTap")}>
        <Choices
          look={look}
          about={t("readTap")}
          items={TAP_MODES.map((m) => ({ key: m, label: t(TAP_LABELS[m]) }))}
          value={settings.tap}
          disabled={settings.mode !== "pages"} // scroll mode: a tap is always the menu
          onChange={(tap) => onChange({ tap })}
        />
      </Setting>
      {settings.tap === "anywhere" && settings.mode === "pages" ? (
        <Small look={look}>{t("readTapAnywhereHint")}</Small>
      ) : null}
      <Setting look={look} label={t("readTurn")}>
        <Choices
          look={look}
          about={t("readTurn")}
          items={TURN_MODES.map((m) => ({ key: m, label: t(TURN_LABELS[m]) }))}
          value={settings.turn}
          disabled={settings.mode !== "pages"} // scroll mode: nothing turns
          onChange={(turn) => onChange({ turn })}
        />
      </Setting>
      {settings.turn !== "none" && settings.mode === "pages" ? (
        <Small look={look}>{t("readTurnHint")}</Small>
      ) : null}
      {volumeKeysAvailable() ? ( // not on iOS, which gives an app no way to take them
        <SwitchRow
          look={look}
          label={t("readVolumeKeys")}
          value={settings.volumeKeys}
          onChange={(volumeKeys) => onChange({ volumeKeys })}
        />
      ) : null}
      {settings.volumeKeys && volumeKeysAvailable() ? (
        <Small look={look}>{t("readVolumeKeysHint")}</Small>
      ) : null}
      <Setting look={look} label={t("readAwake")}>
        <Choices
          look={look}
          about={t("readAwake")}
          items={AWAKE_CHOICES.map((a) => ({ key: a, label: awakeLabel(t, a) }))}
          value={settings.awake}
          onChange={(awake) => onChange({ awake })}
        />
      </Setting>
      {timed ? <Small look={look}>{t("readAwakeHint")}</Small> : null}
      <SwitchRow look={look} label={t("readAuto")} value={settings.autoTurn} onChange={(autoTurn) => onChange({ autoTurn })} />
      {settings.autoTurn ? (
        <>
          <Setting look={look} label="">
            <Chip
              look={look}
              label={t("readAutoFaster")}
              shown=""
              icon="less"
              disabled={autoStep(settings.autoSeconds, -1) === settings.autoSeconds}
              onPress={() => onChange({ autoSeconds: autoStep(settings.autoSeconds, -1) })}
              style={styles.step}
            />
            <Text style={[styles.autoNow, { fontFamily: look.face, color: look.ink }]}>
              {t("readAutoEvery", { n: Math.round(settings.autoSeconds) })}
            </Text>
            <Chip
              look={look}
              label={t("readAutoSlower")}
              shown=""
              icon="add"
              disabled={autoStep(settings.autoSeconds, 1) === settings.autoSeconds}
              onPress={() => onChange({ autoSeconds: autoStep(settings.autoSeconds, 1) })}
              style={styles.step}
            />
          </Setting>
          {settings.mode === "scroll" ? (
            <Small look={look}>{t("readAutoScroll")}</Small>
          ) : null}
          {playing ? <Small look={look}>{t("readAutoPaused")}</Small> : null}
        </>
      ) : null}
      <SwitchRow
        look={look}
        label={t("readShowTitle")}
        value={settings.showTitle}
        onChange={(showTitle) => onChange({ showTitle })}
      />
      <SwitchRow
        look={look}
        label={t("readShowProgress")}
        value={settings.showProgress}
        onChange={(showProgress) => onChange({ showProgress })}
      />
      <SwitchRow
        look={look}
        label={t("readShowClock")}
        value={settings.showClock}
        onChange={(showClock) => onChange({ showClock })}
      />
      <SwitchRow
        look={look}
        label={t("readShowBattery")}
        value={settings.showBattery}
        onChange={(showBattery) => onChange({ showBattery })}
      />
      <SwitchRow
        look={look}
        label={t("readStatusBar")}
        value={settings.statusBar}
        onChange={(statusBar) => onChange({ statusBar })}
      />
      <SwitchRow
        look={look}
        label={t("readSpeakerColours")}
        value={settings.speakerColours}
        onChange={(speakerColours) => onChange({ speakerColours })}
      />
    </>
  );
}

type SwitchRowProps = {
  look: Look;
  label: string;
  value: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
};

function SwitchRow({ look, label, value, disabled, onChange }: SwitchRowProps) {
  return (
    <View style={[styles.setting, disabled && ui.disabled]}>
      <Text style={[styles.switchLabel, { fontFamily: look.face, color: look.ink }]}>{label}</Text>
      <Switch
        accessibilityLabel={label}
        style={styles.switch} // by itself it sits at the row's top
        value={value}
        disabled={disabled}
        onValueChange={onChange}
        {...(Platform.OS === "ios"
          ? {
              // iOS colours the track; its knob is white, which the light accent of a dark theme would hide.
              trackColor: { true: look.fill },
              ios_backgroundColor: look.rule,
              thumbColor: look.dark ? (value ? look.onFill : look.knob) : undefined,
            }
          : { trackColor: { false: look.rule, true: look.faint }, thumbColor: value ? look.accent : look.knob })}
      />
    </View>
  );
}

function Setting({ look, label, children }: { look: Look; label: string; children: ReactNode }) {
  const large = useLargeText();
  return (
    <View style={large ? styles.stacked : styles.setting}>
      {label ? (
        <Text style={[!large && styles.settingLabel, styles.labelText, { fontFamily: look.face, color: look.muted }]}>{label}</Text>
      ) : large ? null : (
        <View style={styles.settingLabel} />
      )}
      <View style={[styles.choices, large && styles.choicesBelow]}>{children}</View>
    </View>
  );
}

type SearchProps = {
  look: Look;
  found: Found | null; // the last search, kept while the reader is open
  nameOf: (chapter: number) => string;
  showParts: ((parts: string[]) => string[]) | null; // a snippet as shown; null: as it is
  onSearch: (query: string) => void;
  onGo: (hit: SearchHit) => void;
  onClose: () => void;
};

/** Search through the whole book. It runs when the query is sent, not while it is typed. */
export function SearchSheet({ look, found, nameOf, showParts, onSearch, onGo, onClose }: SearchProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState(found?.query ?? "");
  const hits = found?.result.hits ?? [];
  const more = found?.result.more ? " " + t("readSearchMore", { n: SEARCH_LIMIT }) : "";
  const summary = !found
    ? ""
    : hits.length === 0
      ? t("readSearchNone")
      : t("readSearchCount", { n: hits.length }) + more;
  return (
    <Sheet look={look} title={t("readSearch")} tall onClose={onClose}>
      <TextInput
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={() => onSearch(query)}
        placeholder={t("readSearchHint")}
        placeholderTextColor={look.faint}
        accessibilityLabel={t("readSearch")}
        autoFocus={!found}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        maxLength={100}
        selectionColor={look.accent}
        style={[styles.query, { color: look.ink, borderColor: look.rule, backgroundColor: look.control }]}
      />
      {summary ? (
        <Small look={look} live>
          {summary}
        </Small>
      ) : null}
      <FlatList
        style={styles.fill}
        data={hits}
        keyExtractor={(_hit, i) => String(i)}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item: hit }) => {
          // Converted as one piece, so the match is cut out exactly where it was found.
          const [before, match, after] = showParts ? showParts([hit.before, hit.match, hit.after]) : [hit.before, hit.match, hit.after];
          return (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              Keyboard.dismiss();
              onGo(hit);
            }}
            style={({ pressed }) => [
              styles.entry,
              styles.hit,
              { borderBottomColor: look.rule },
              pressed && { backgroundColor: look.wash },
            ]}
          >
            <Small look={look} lines={1}>
              {nameOf(hit.chapter)}
            </Small>
            <Text numberOfLines={1} style={[styles.quote, { color: look.ink }]}>
              {before}
              <Text style={[styles.match, { color: look.accent, backgroundColor: look.wash }]}>{match}</Text>
              {after}
            </Text>
          </Pressable>
          );
        }}
      />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  chip: { minHeight: 40, paddingHorizontal: 14, borderRadius: radius.inner, alignItems: "center", justifyContent: "center" },
  chipText: { fontSize: size.control, lineHeight: 20 },
  row: {
    height: ROW,
    flexDirection: "row",
    alignItems: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowAudio: { gap: 4, paddingRight: 8 },
  rowGo: { flex: 1, alignSelf: "stretch", justifyContent: "center", paddingHorizontal: 8 },
  rowName: { fontSize: size.body, lineHeight: 22 },
  quote: { fontSize: size.body, lineHeight: 23 }, // a piece of the book's text: in the font it is read in
  entry: { minHeight: ENTRY, flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  entryText: { flex: 1, minHeight: ENTRY, justifyContent: "center", gap: 3, paddingVertical: 8, paddingHorizontal: 8 },
  hit: {
    flexDirection: "column",
    alignItems: "stretch",
    justifyContent: "center",
    gap: 3,
    paddingVertical: 8,
    paddingHorizontal: 8,
  },
  empty: { paddingVertical: 16, paddingHorizontal: 8 },
  setting: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: TOUCH },
  stacked: { gap: 6 },
  settingLabel: { width: 76 },
  labelText: { fontSize: size.small, lineHeight: 19 },
  switch: { alignSelf: "center" },
  switchLabel: { flex: 1, fontSize: size.body, lineHeight: 22 },
  choices: { flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  choicesBelow: { flex: 0 },
  step: { minWidth: 52 },
  sizeNow: { minWidth: 32, textAlign: "center", fontFamily: font.mono, fontVariant: ["tabular-nums"], fontSize: size.h3 },
  autoNow: { minWidth: 96, textAlign: "center", fontSize: size.control },
  swatch: { borderWidth: 2 },
  sheetBody: { flexGrow: 0, flexShrink: 1 },
  sheetList: { gap: 10 },
  picker: { gap: 6 },
  dot: { width: 30, height: 30, borderRadius: 15, borderWidth: 2 },
  hex: {
    minWidth: 96,
    minHeight: 44,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.inner,
    borderWidth: StyleSheet.hairlineWidth,
    fontFamily: font.mono,
    fontSize: size.control,
  },
  query: {
    minHeight: TOUCH,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.inner,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 16,
  },
  match: { fontWeight: "700" },
});
