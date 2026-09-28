import { memo, useState, useEffect, useRef } from "react";
import type { AxNode } from "../../ax-shared";
import { useAxSelectionContext, useAxSnapshotContext } from "../hooks/use-ax-snapshot";
import { generateXPath, generatePredicateString, generateClassChain } from "../utils/xpath";
import { isAxeUnavailable } from "../utils/ax";
import { Panel, PanelCloseButton, PanelHeader, PanelTitle } from "../Panel";
import { SettingSwitch } from "./setting-switch";
import { Copy, Check } from "lucide-react";
import { PANEL_BACKGROUND } from "./panel-colors";

function findNodeByKey(root: AxNode, key: string): AxNode | null {
  if ((root.id || root.path) === key) return root;
  if (root.children) {
    for (const child of root.children) {
      const found = findNodeByKey(child, key);
      if (found) return found;
    }
  }
  return null;
}

export function AxDomPanel({
  open,
  onClose,
  overlayEnabled,
  onToggleOverlay,
  width,
}: {
  open: boolean;
  onClose: () => void;
  overlayEnabled: boolean;
  onToggleOverlay: () => void;
  width: number;
}) {
  const { snapshot } = useAxSnapshotContext();
  const { selectedKey } = useAxSelectionContext();
  const tree = snapshot?.tree;
  const axeUnavailable = isAxeUnavailable(snapshot);
  const error = snapshot?.errors?.[0] ?? null;

  const selectedNode = tree && selectedKey ? findNodeByKey(tree, selectedKey) : null;

  return (
    <Panel open={open} width={width} side="left" style={{ backgroundColor: PANEL_BACKGROUND }}>
      <PanelHeader>
        <PanelTitle>DOM Inspector</PanelTitle>
        <div className="flex items-center gap-2">
          <SettingSwitch
            label="Overlay"
            checked={overlayEnabled}
            onChange={onToggleOverlay}
          />
          <PanelCloseButton onClick={onClose} />
        </div>
      </PanelHeader>

      {open && (
        <div className="flex-1 flex flex-col min-h-0">
          {axeUnavailable ? (
            <div className="flex-1 flex items-center justify-center text-[12px] text-white/45 p-4 text-center">
              AX unavailable on this simulator.
            </div>
          ) : !tree ? (
            <div className="flex-1 flex items-center justify-center gap-2 p-4 text-[12px] text-white/45 text-center">
              {!error && (
                <span
                  aria-hidden="true"
                  className="size-3.5 shrink-0 rounded-full border-2 border-white/20 border-t-white/60 animate-[grid-spin_0.8s_linear_infinite]"
                />
              )}
              <span>{error ?? "Waiting for accessibility data…"}</span>
            </div>
          ) : (
            <>
              <div className="flex-1 overflow-y-auto overflow-x-hidden [scrollbar-width:thin] p-2 min-h-0">
                <TreeNode node={tree} rootNode={tree} selectedNodePath={selectedNode?.path} defaultExpanded={true} />
              </div>
              <SelectedElementDetails node={selectedNode} rootNode={tree} />
            </>
          )}
        </div>
      )}
    </Panel>
  );
}


function CopyableProperty({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const onCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="flex flex-col group/prop">
      <span className="text-white/40 mb-0.5">{label}</span>
      <div 
        className="relative flex items-start text-white/80 font-mono break-all select-text p-1.5 bg-white/[0.04] rounded hover:bg-white/[0.08] transition-colors pr-8 group"
      >
        <span className="flex-1">{value}</span>
        <button
          onClick={onCopy}
          className="absolute right-1 top-1 w-6 h-6 flex items-center justify-center rounded bg-white/10 opacity-0 group-hover:opacity-100 transition-opacity hover:bg-white/20 text-white/80"
          title="Copy"
        >
          {copied ? <Check size={12} className="text-green-400" /> : <Copy size={12} />}
        </button>
      </div>
    </div>
  );
}

function SelectedElementDetails({ node, rootNode }: { node: AxNode | null; rootNode: AxNode }) {
  if (!node) {
    return (
      <div className="shrink-0 p-3 bg-white/[0.03] border-t border-white/10 text-center text-white/40 text-[10px]">
        Select an element to view details
      </div>
    );
  }
  
  const properties = [
    { label: "AX ID", value: node.id !== node.path ? node.id : "-" },
    { label: "Label", value: node.label || "-" },
    { label: "Value", value: node.value || "-" },
    { label: "Type", value: node.type || "-" },
    { label: "Role", value: node.role || "-" },
    { label: "Enabled", value: node.enabled ? "true" : "false" },
    { label: "Frame", value: `{x: ${Math.round(node.frame.x)}, y: ${Math.round(node.frame.y)}, w: ${Math.round(node.frame.width)}, h: ${Math.round(node.frame.height)}}` },
    { label: "XPath", value: generateXPath(rootNode, node.path) || "-" },
    { label: "Predicate String", value: generatePredicateString(node) || "-" },
    { label: "Class Chain", value: generateClassChain(node) || "-" },
    { label: "Appium Code", value: (node.id && node.id !== node.path) ? `driver.findElement(AppiumBy.accessibilityId("${node.id}"))` : (generatePredicateString(node) ? `driver.findElement(AppiumBy.iOSNsPredicateString("${generatePredicateString(node)}"))` : "-") }
  ].filter(p => p.value !== "-");

  const copyProperty = (val: string) => {
    navigator.clipboard.writeText(val);
  };

  return (
    <div className="shrink-0 max-h-[35%] overflow-y-auto [scrollbar-width:thin] p-3 bg-white/[0.03] border-t border-white/10 text-[10px]">
      <div className="text-white/50 font-semibold uppercase tracking-[0.05em] mb-2 flex justify-between">
        <span>Selected Element</span>
      </div>
      <div className="flex flex-col gap-2">
        {properties.map(p => (
          <CopyableProperty key={p.label} label={p.label} value={p.value} />
        ))}
      </div>
    </div>
  );
}

const TreeNode = memo(function TreeNode({
  node,
  rootNode,
  selectedNodePath,
  defaultExpanded = false,
  depth = 0,
}: {
  node: AxNode;
  rootNode: AxNode;
  selectedNodePath?: string;
  defaultExpanded?: boolean;
  depth?: number;
}) {
  const { highlightedKey, setHighlightedKey, selectedKey, setSelectedKey } = useAxSelectionContext();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const rowRef = useRef<HTMLDivElement>(null);
  const hasChildren = node.children && node.children.length > 0;
  const key = node.id || node.path;
  const isHovered = key === highlightedKey;
  const isSelected = key === selectedKey;

  useEffect(() => {
    if (isSelected && rowRef.current) {
      rowRef.current.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [isSelected]);

  useEffect(() => {
    if (selectedNodePath && selectedNodePath.startsWith(node.path + ".") && hasChildren) {
      setExpanded(true);
    }
  }, [selectedNodePath, node.path, hasChildren]);

  const onToggleExpand = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (hasChildren) setExpanded(!expanded);
  };

  const onRowClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedKey(key);
  };

  const [copied, setCopied] = useState(false);
  const copyXPath = (e: React.MouseEvent) => {
    e.stopPropagation();
    const xpath = generateXPath(rootNode, node.path);
    if (xpath) {
      navigator.clipboard.writeText(xpath);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const roleOrType = node.role || node.type || "Element";
  const size = `${Math.round(node.frame.width)}x${Math.round(node.frame.height)}`;

  let bgClass = "hover:bg-white/[0.04] border border-transparent";
  if (isSelected) {
    bgClass = "bg-[#0a84ff]/20 border-[#0a84ff]/40";
  } else if (isHovered) {
    bgClass = "bg-white/[0.08] border-transparent";
  }

  return (
    <div className="flex flex-col min-w-0">
      <div
        ref={rowRef}
        className={`group flex items-center gap-1 rounded py-1 px-1 mb-0.5 min-w-0 cursor-default transition-all ${bgClass}`}
        style={{ paddingLeft: `${depth * 14 + 4}px` }}
        onMouseEnter={() => setHighlightedKey(key)}
        onMouseLeave={() => setHighlightedKey(null)}
        onClick={onRowClick}
      >
        <div 
          className="flex items-center justify-center w-4 h-4 shrink-0 text-white/40 hover:text-white/80 cursor-pointer transition-colors"
          onClick={onToggleExpand}
        >
          {hasChildren ? (
            <span className={`text-[9px] transition-transform ${expanded ? "rotate-90" : ""}`}>▶</span>
          ) : (
            <span className="w-1 h-1 rounded-full bg-white/20"></span>
          )}
        </div>
        
        <div className="flex flex-col flex-1 min-w-0 overflow-hidden ml-0.5" title={`${node.label} - ${roleOrType} (${size})`}>
           <span className="text-white/90 text-[11.5px] whitespace-nowrap text-ellipsis overflow-hidden">
             {node.label || roleOrType}
           </span>
           <span className="text-white/45 text-[9.5px] font-mono whitespace-nowrap text-ellipsis overflow-hidden">
             {roleOrType} <span className="opacity-50 mx-0.5">•</span> {size}
           </span>
        </div>

        <button 
          onClick={copyXPath}
          className={`shrink-0 text-[9px] px-1.5 py-0.5 rounded transition-all ${copied ? "bg-green-500/20 text-green-400 opacity-100" : "opacity-0 group-hover:opacity-100 bg-white/10 hover:bg-white/20 text-white/70"}`}
          title="Copy Appium XPath"
        >
          {copied ? "Copied!" : "XPath"}
        </button>
      </div>

      {hasChildren && expanded && (
        <div className="flex flex-col">
          {node.children.map((child, i) => (
            <TreeNode 
              key={child.id || child.path || i} 
              node={child} 
              rootNode={rootNode}
              depth={depth + 1} 
            />
          ))}
        </div>
      )}
    </div>
  );
});
