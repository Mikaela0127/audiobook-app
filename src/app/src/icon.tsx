// A line icon. It says nothing to a screen reader: the control it is in carries the label.
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { FILLED, ICONS, SOLID, type IconName } from "./iconPaths";

export type { IconName } from "./iconPaths";

export function Icon({ name, colour, size = 20, weight = 1.8 }: { name: IconName; colour: string; size?: number; weight?: number }) {
  const filled = FILLED.has(name);
  return (
    <View
      style={{ width: size, height: size }}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width={size} height={size} viewBox="0 0 24 24">
        <Path
          d={ICONS[name]}
          fill={filled || SOLID.has(name) ? colour : "none"}
          stroke={filled ? "none" : colour}
          strokeWidth={weight}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </Svg>
    </View>
  );
}
