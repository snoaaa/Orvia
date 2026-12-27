import { useI18n } from "@/i18n";
import type { MessageCitation } from "@/models/chat";
import { citationNotice, tokenizeCitationText } from "@/utils/chat-helpers";
import * as WebBrowser from "expo-web-browser";
import React, { useMemo } from "react";
import { Linking, Platform, StyleSheet, Text, View } from "react-native";
import { useCSSVariable } from "uniwind";
import Markdown from "./markdown";

const VAR_NAMES = [
  "--app-foreground",
  "--app-muted-foreground",
  "--app-border",
  "--app-secondary",
  "--app-muted",
  "--app-accent",
  // Tailwind blue
  "--color-blue-400",
] as const;

/**
 * Convert single newlines to hard breaks (two trailing spaces) so they render
 * the same way they appear during streaming. Skips fenced code blocks.
 */
function preserveNewlines(md: string): string {
  return md.replace(/(```[\s\S]*?```)|(\n)/g, (match, codeBlock) =>
    codeBlock ? match : "  \n",
  );
}

export function ChatMarkdown({
  children,
  citations,
  onPressCitation,
}: {
  children: string;
  citations?: MessageCitation[];
  onPressCitation?: (citation: MessageCitation) => void;
}) {
  const { translations } = useI18n();
  const [text, text2, border, bg2, bg3, fill3, link] = useCSSVariable(
    VAR_NAMES as unknown as string[],
  ) as string[];

  const isWeb = process.env.EXPO_OS === "web";
  const baseFontSize = isWeb ? 13 : 16;
  const baseLineHeight = isWeb ? 21.5 : 22;

  const citationsByMarker = useMemo(() => {
    const map = new Map<number, MessageCitation>();
    for (const citation of citations ?? []) {
      map.set(citation.marker, citation);
    }
    return map;
  }, [citations]);

  const validMarkers = useMemo(
    () => new Set(citationsByMarker.keys()),
    [citationsByMarker],
  );

  // Only overrides — defaults from utils.ts are merged automatically
  const markdownStyles = {
    heading1: { fontSize: 24, color: text },
    heading2: { fontSize: 20, lineHeight: 28, fontWeight: "bold" as const, color: text },
    heading3: { fontSize: 18, color: text },
    heading4: { fontSize: 16, color: text },
    heading5: { fontSize: 14, color: text },
    heading6: { fontSize: 12, color: text },
    paragraph: { fontSize: baseFontSize, lineHeight: baseLineHeight, marginVertical: 8 },
    text: { color: text, fontSize: baseFontSize, lineHeight: baseLineHeight },
    thematicBreak: { backgroundColor: border },
    blockquote: { backgroundColor: bg3, borderColor: border, paddingHorizontal: 8 },
    codeContainer: { backgroundColor: fill3, padding: 12, borderRadius: 8 },
    codeText: {
      fontSize: isWeb ? 12 : 14,
      color: text,
      fontFamily: Platform.select({ ios: "ui-monospace", default: "monospace" }),
    },
    inlineCode: {
      fontFamily: Platform.select({ ios: "ui-monospace", default: "monospace" }),
      paddingHorizontal: 4,
      fontSize: isWeb ? 12 : 15,
      color: text,
      overflow: "hidden" as const,
      borderRadius: 4,
      backgroundColor: fill3,
    },
    link: { fontSize: baseFontSize, color: link },
    image: { height: 200, aspectRatio: 16 / 9, backgroundColor: fill3, borderRadius: 8 },
    listBullet: { color: text2, fontVariant: ["tabular-nums" as const], marginRight: 8 },
    table: { borderColor: border, borderRadius: 8 },
    tableRow: { borderBottomColor: border },
    tableHeaderRow: { backgroundColor: bg2 },
    tableCell: { padding: 10, borderRightColor: border },
    tableHeaderCell: { backgroundColor: bg2 },
    tableCellText: { color: text },
    tableHeaderCellText: { color: text },
  };

  return (
    <Markdown
      styles={markdownStyles}
      onLinkPress={(url) => {
        if (process.env.EXPO_OS === "web") {
          Linking.openURL(url);
        } else {
          WebBrowser.openBrowserAsync(url, {
            presentationStyle: WebBrowser.WebBrowserPresentationStyle.AUTOMATIC,
          });
        }
      }}
      renderRules={{
        text: ({ node, styles, parentStack }) => {
          const inLink = parentStack.some((p) => p.type === "link");
          if (!inLink && validMarkers.size > 0 && onPressCitation) {
            const tokens = tokenizeCitationText(node.value, validMarkers);
            const hasCitation = tokens.some((t) => t.type === "citation");
            if (hasCitation) {
              return (
                <Text
                  key={node.key}
                  style={styles.text as any}
                  maxFontSizeMultiplier={1.2}
                >
                  {tokens.map((token, idx) => {
                    if (token.type === "text") {
                      return token.value;
                    }
                    const citation = citationsByMarker.get(token.marker);
                    if (!citation) {
                      return token.label;
                    }
                    const unavailable = !citation.available;
                    const a11yLabel = unavailable
                      ? `${token.label} ${citation.documentName} (${
                          citationNotice(citation) === "reindexing"
                            ? translations.chat.sourceReindexingTitle
                            : translations.chat.sourceUnavailableTitle
                        })`
                      : `${token.label} ${citation.documentName}`;
                    return (
                      <Text
                        key={`${node.key}-c-${idx}`}
                        onPress={() => onPressCitation(citation)}
                        accessibilityRole="button"
                        accessibilityLabel={a11yLabel}
                        style={[
                          fullStyles.citationMarker,
                          {
                            fontSize: isWeb ? 11.5 : 13.5,
                            color: unavailable ? text2 : text,
                            backgroundColor: bg3,
                            textDecorationLine: citationNotice(citation) === "removed"
                              ? "line-through"
                              : "none",
                          },
                          isWeb &&
                            ({
                              borderWidth: 1,
                              borderColor: border,
                              borderRadius: 4,
                              paddingHorizontal: 4,
                              paddingVertical: 1,
                              cursor: "pointer",
                            } as any),
                        ]}
                      >
                        {token.label}
                      </Text>
                    );
                  })}
                </Text>
              );
            }
          }

          return (
            <Text
              key={node.key}
              style={styles.text as any}
              maxFontSizeMultiplier={1.2}
            >
              {node.value}
            </Text>
          );
        },
        listItem: ({ node, styles, children, extras }) => (
          <View key={node.key} style={styles.listItem as any}>
            {extras?.customListStyleType ? (
              extras.customListStyleType
            ) : (
              <Text
                style={[
                  styles.listBullet as any,
                  extras?.ordered
                    ? fullStyles.orderedBullet
                    : fullStyles.unorderedBullet,
                ]}
              >
                {extras?.listStyleType}
              </Text>
            )}
            <View style={styles.listItemContent as any}>{children}</View>
          </View>
        ),
      }}
      markdown={preserveNewlines(children)}
    />
  );
}

const fullStyles = StyleSheet.create({
  citationMarker: {
    fontFamily: Platform.select({ ios: "ui-monospace", default: "monospace" }),
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  orderedBullet: {
    fontFamily: Platform.select({ ios: "ui-monospace", default: "monospace" }),
    fontWeight: "normal",
  },
  unorderedBullet: {
    fontSize: 18,
    fontWeight: "900",
  },
});
