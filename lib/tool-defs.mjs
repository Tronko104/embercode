export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Reads a text file. Returns the content with line numbers. Use offset and limit for large files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path inside the working folder (relative, or absolute inside it)" },
          offset: { type: "integer", description: "First line to read (1-based)" },
          limit: { type: "integer", description: "Maximum number of lines to read" }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Writes or overwrites a text file. Creates missing folders.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path" },
          content: { type: "string", description: "Full file content" }
        },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replaces an exact block of text in a file. old_string must appear exactly as in the file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path" },
          old_string: { type: "string", description: "Exact text to replace" },
          new_string: { type: "string", description: "New text" },
          replace_all: { type: "boolean", description: "Replace all occurrences" }
        },
        required: ["path", "old_string", "new_string"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "Lists the files and folders in a directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory, default: working folder" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Searches for a string or regular expression in the text files of a folder. Skips .git, node_modules and binary files.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Text or regex to search for" },
          path: { type: "string", description: "File or folder to search in" },
          ignore_case: { type: "boolean", description: "Ignore case" }
        },
        required: ["pattern"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Runs a shell command in the working folder. Returns stdout, stderr and exit code.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Command to run with bash -lc" },
          timeout_sec: { type: "integer", description: "Timeout in seconds (default 120, max 600)" }
        },
        required: ["command"]
      }
    }
  }
]
