/** The ways to mark something, with their names and pictures. */
import {
  AudioLines,
  Box,
  Brush,
  type LucideIcon,
  PenTool,
  PersonStanding,
  Spline,
  Square,
  Table2,
  Type,
} from "lucide-react";
import type { Kind } from "./edits";

export const KINDS: Partial<Record<Kind, { name: string; icon: LucideIcon }>> = {
  bbox: { name: "Box", icon: Square },
  polygon: { name: "Outline", icon: PenTool },
  mask: { name: "Mask", icon: Brush },
  polyline: { name: "Line", icon: Spline },
  keypoints: { name: "Points", icon: PersonStanding },
  table: { name: "Table", icon: Table2 },
  cuboid: { name: "3D box", icon: Box },
  span: { name: "Words", icon: Type },
  segment: { name: "Time", icon: AudioLines },
};
