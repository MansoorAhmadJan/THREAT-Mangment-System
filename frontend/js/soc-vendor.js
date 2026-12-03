import { computePosition, offset, flip, shift, autoUpdate } from "@floating-ui/dom";
import { init, use } from "echarts/core";
import { BarChart, LineChart, PieChart } from "echarts/charts";
import { GridComponent, TooltipComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import {
  createIcons, LayoutDashboard, ShieldAlert, Radar, Shield, BadgeCheck, Server,
  Contact, Users, ScrollText, PanelLeftClose, PanelLeftOpen, Menu, X, Search,
  ChevronDown, ChevronRight, ShieldCheck
} from "lucide";
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-sans/latin-700.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";

use([BarChart, LineChart, PieChart, GridComponent, TooltipComponent, CanvasRenderer]);

const localPreview = ["localhost", "127.0.0.1", "[::1]", ""].includes(window.location.hostname);
const apiBase = CTMS_API_BASE_URL || new URL("/api/", localPreview ? "http://localhost:3000" : window.location.origin).href;

window.socVendor = {
  apiBase,
  socketOrigin: CTMS_SOCKET_URL || new URL(apiBase).origin,
  renderIcons: () => createIcons({ icons: {
    LayoutDashboard, ShieldAlert, Radar, Shield, BadgeCheck, Server, Contact, Users, ScrollText,
    PanelLeftClose, PanelLeftOpen, Menu, X, Search, ChevronDown, ChevronRight, ShieldCheck
  }, attrs: { "aria-hidden": "true" } }),
  floating: { computePosition, offset, flip, shift, autoUpdate }
};

window.createSocChart = (element, configuration) => {
  const { type, data, horizontal } = configuration;
  const values = data.datasets[0];
  const colors = Array.isArray(values.backgroundColor) ? values.backgroundColor : undefined;
  const style = getComputedStyle(document.body);
  const text = style.getPropertyValue("--subtext").trim();
  const border = style.getPropertyValue("--border").trim();
  const panel = style.getPropertyValue("--panel").trim();
  const foreground = style.getPropertyValue("--text").trim();
  const chart = init(element, undefined, { renderer: "canvas" });
  const motion = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  const option = {
    color: colors,
    animation: motion,
    animationDuration: 220,
    textStyle: { fontFamily: "IBM Plex Sans, sans-serif", color: text },
    tooltip: {
      trigger: type === "doughnut" ? "item" : "axis",
      renderMode: "richText",
      confine: true,
      backgroundColor: panel,
      borderColor: border,
      textStyle: { color: foreground }
    }
  };
  if (type === "doughnut") {
    option.series = [{
      type: "pie",
      radius: ["66%", "90%"],
      label: { show: false },
      emphasis: { scale: true, scaleSize: 6 },
      data: data.labels.map((name, index) => ({ name, value: values.data[index] }))
    }];
  } else {
    option.grid = { top: 13, left: 34, right: 18, bottom: 22 };
    option.xAxis = {
      type: "category", data: data.labels,
      axisLine: { lineStyle: { color: border } }, axisTick: { show: false },
      axisLabel: { color: text }
    };
    option.yAxis = {
      type: "value", minInterval: 1, axisLabel: { color: text },
      splitLine: { lineStyle: { color: border } }
    };
    if (horizontal) {
      [option.xAxis, option.yAxis] = [option.yAxis, option.xAxis];
      option.grid.left = 106;
      option.yAxis.inverse = true;
      Object.assign(option.yAxis.axisLabel, { width: 92, overflow: "truncate" });
    }
    option.series = [{
      type, name: values.label ?? "Incidents", data: colors ? values.data.map((value, index) => ({
        value, itemStyle: { color: colors[index], borderRadius: horizontal ? [0, 5, 5, 0] : [5, 5, 0, 0] }
      })) : values.data, smooth: type === "line", barMaxWidth: 48,
      lineStyle: { color: values.borderColor, width: 2 },
      itemStyle: { color: values.borderColor },
      ...(type === "line" ? { areaStyle: { color: values.backgroundColor } } : {})
    }];
  }
  chart.setOption(option);
  const observer = new ResizeObserver(() => chart.resize());
  observer.observe(element);
  return {
    destroy() {
      observer.disconnect();
      chart.dispose();
    }
  };
};
