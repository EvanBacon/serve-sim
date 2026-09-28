import { useState, useRef, useEffect } from "react";
import type { AxNode } from "../../ax-shared";
import { useAxSelectionContext, useAxSnapshotContext } from "../hooks/use-ax-snapshot";
import { generateXPath, generatePredicateString, generateClassChain } from "../utils/xpath";
import { Search } from "lucide-react";

export function AxFindBar() {
  const { snapshot } = useAxSnapshotContext();
  const { setSelectedKey, setHighlightedKey } = useAxSelectionContext();
  const [strategy, setStrategy] = useState("id");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<AxNode[] | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  const tree = snapshot?.tree;

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (!tree || !query.trim()) return;
    
    const q = query.toLowerCase();
    const matches: AxNode[] = [];

    const walk = (node: AxNode) => {
      let isMatch = false;
      if (strategy === "id") {
        isMatch = !!node.id && node.id.toLowerCase().includes(q);
      } else if (strategy === "label") {
        isMatch = !!node.label && node.label.toLowerCase().includes(q);
      } else if (strategy === "type") {
        const t = (node.role || node.type || "").toLowerCase();
        isMatch = t.includes(q);
      } else if (strategy === "xpath") {
        const xp = generateXPath(tree, node.path)?.toLowerCase() || "";
        isMatch = xp.includes(q);
      } else if (strategy === "predicate") {
        const xp = generatePredicateString(node)?.toLowerCase() || "";
        isMatch = xp.includes(q);
      } else if (strategy === "classchain") {
        const xp = generateClassChain(node)?.toLowerCase() || "";
        isMatch = xp.includes(q);
      }
      
      if (isMatch) matches.push(node);
      if (node.children) {
        for (const child of node.children) walk(child);
      }
    };

    walk(tree);
    setResults(matches);
    setIsOpen(true);

    if (matches.length > 0) {
      const firstKey = matches[0].id || matches[0].path;
      setSelectedKey(firstKey);
    }
  };

  const selectResult = (node: AxNode) => {
    const key = node.id || node.path;
    setSelectedKey(key);
    setIsOpen(false);
  };

  if (!tree) return null;

  return (
    <div ref={wrapperRef} className="fixed top-4 left-1/2 -translate-x-1/2 z-50 flex flex-col w-[400px]">
      <form 
        onSubmit={handleSearch} 
        className="flex items-center bg-panel-bg/90 backdrop-blur-[12px] border border-white/10 shadow-[0_8px_32px_rgba(0,0,0,0.6)] rounded-[12px] p-1.5"
      >
        <select 
          value={strategy}
          onChange={e => setStrategy(e.target.value)}
          className="bg-transparent text-white/70 text-[12px] rounded px-2 py-1.5 border-none outline-none focus:text-white cursor-pointer"
        >
          <option value="id">AX ID</option>
          <option value="predicate">Predicate String</option>
          <option value="classchain">Class Chain</option>
          <option value="xpath">XPath</option>
          <option value="label">Label</option>
          <option value="type">Type/Role</option>
        </select>
        
        <div className="w-px h-4 bg-white/10 mx-1" />
        
        <input
          type="text"
          value={query}
          onChange={e => setQuery(e.target.value)}
          onFocus={() => { if (results) setIsOpen(true); }}
          placeholder="Find Element..."
          className="flex-1 bg-transparent text-white text-[13px] rounded px-2 py-1.5 border-none outline-none placeholder-white/30"
        />
        
        <button 
          type="submit"
          className="flex items-center justify-center w-8 h-8 rounded-lg bg-white/5 hover:bg-white/15 text-white/70 transition-colors"
        >
          <Search size={14} strokeWidth={2} />
        </button>
      </form>

      {isOpen && results !== null && (
        <div className="mt-2 bg-panel-bg/95 backdrop-blur-[12px] border border-white/10 shadow-[0_12px_40px_rgba(0,0,0,0.7)] rounded-[12px] flex flex-col overflow-hidden max-h-[300px]">
          <div className="px-3 py-2 text-[10px] font-semibold text-white/40 uppercase tracking-[0.05em] border-b border-white/5">
            {results.length === 0 ? "No matches found" : `${results.length} Match(es) found`}
          </div>
          
          <div className="flex flex-col overflow-y-auto [scrollbar-width:thin]">
            {results.map((node, idx) => {
              const roleOrType = node.role || node.type || "Element";
              return (
                <div 
                  key={idx}
                  onClick={() => selectResult(node)}
                  onMouseEnter={() => setHighlightedKey(node.id || node.path)}
                  onMouseLeave={() => setHighlightedKey(null)}
                  className="flex flex-col p-2 hover:bg-[#0a84ff]/20 cursor-pointer transition-colors border-b border-white/5 last:border-0"
                >
                  <span className="text-white/90 text-[12px] font-medium truncate">{node.label || roleOrType}</span>
                  <span className="text-white/45 text-[10px] font-mono truncate mt-0.5">
                    {strategy === "xpath" ? generateXPath(tree, node.path) : strategy === "predicate" ? generatePredicateString(node) : strategy === "classchain" ? generateClassChain(node) : (node.id !== node.path ? node.id : roleOrType)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
