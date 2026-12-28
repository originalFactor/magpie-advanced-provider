// 图标统一来自 Lucide（shadcn-vue 默认图标库），随页面打包，不依赖网络或字体。
import {
  Activity, ArrowDown, ArrowUp, Braces, Check, ChevronRight, CircleAlert, CircleCheck, CircleHelp, CircleX,
  Clock, Copy, Database, Eye, EyeOff, FileJson, GripVertical, Info, KeyRound, LayoutDashboard, LayoutGrid, List, Link2, LoaderCircle,
  Menu, Plus, QrCode, RefreshCw, RotateCcw, RotateCw, Route, Save, Search, Send, Server, Settings, ShieldCheck,
  Trash2, TriangleAlert, Upload, Wallet, X, Zap,
} from "@lucide/vue";
import { defineComponent, type Component, type PropType } from "vue";
import { h } from "./vnode.ts";

const icons = {
  "list": List, "cards": LayoutGrid,
  "eye": Eye, "eye-off": EyeOff, "close": X, "up": ArrowUp, "down": ArrowDown, "plus": Plus, "grip": GripVertical,
  "refresh": RefreshCw, "check": Check, "chevron-right": ChevronRight, "menu": Menu, "dashboard": LayoutDashboard,
  "activity": Activity, "settings": Settings, "route": Route, "send": Send, "braces": Braces, "save": Save,
  "rotate-ccw": RotateCcw, "rotate-cw": RotateCw, "shield": ShieldCheck, "alert": CircleAlert, "info": Info,
  "loader": LoaderCircle, "copy": Copy, "trash": Trash2, "upload": Upload, "wallet": Wallet, "key": KeyRound,
  "server": Server, "database": Database, "clock": Clock, "zap": Zap, "search": Search, "qr": QrCode,
  "file-json": FileJson, "link": Link2, "circle-x": CircleX, "circle-check": CircleCheck, "triangle-alert": TriangleAlert,
  "circle-help": CircleHelp,
} satisfies Record<string, Component>;

export type IconName = keyof typeof icons;

export default defineComponent({
  name: "Icon",
  props: { name: { type: String as PropType<IconName>, required: true }, size: { type: Number, default: 16 } },
  setup(props) {
    return () => h(icons[props.name], {
      class: `icon icon-${props.name}`,
      size: props.size,
      strokeWidth: 1.8,
      "aria-hidden": "true",
      focusable: "false",
    });
  },
});
