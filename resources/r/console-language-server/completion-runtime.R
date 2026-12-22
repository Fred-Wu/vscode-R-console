# Parse stored function signatures without evaluating any defaults.
console_parse_signature <- function(signature) {
    if (!is.character(signature) || length(signature) != 1L) return(NULL)
    parsed <- tryCatch(parse(text = paste0(signature, "\nNULL"), keep.source = FALSE),
        error = function(e) NULL)
    if (length(parsed) != 1L || !is.call(parsed[[1L]]) ||
        !identical(parsed[[1L]][[1L]], quote(`function`)) || !is.null(parsed[[1L]][[3L]])) return(NULL)
    parsed[[1L]]
}

console_call_path <- function(source, include_calls = FALSE) {
    # NULL denotes a namespace-qualified root; an empty static root means
    # analysis could not verify its scope and must not borrow package metadata.
    unknown <- if (include_calls) list(root = "") else NULL
    max_bytes <- if (include_calls) 65536L else 4096L
    if (!is.character(source) || length(source) != 1L || is.na(source) ||
        nchar(source, type = "bytes") > max_bytes) return(unknown)
    root <- tryCatch(str2lang(source), error = function(e) NULL)
    indices <- character()
    for (i in seq_len(if (include_calls) 64L else 13L)) {
        if (is.symbol(root)) return(list(root = as.character(root), indices = unique(indices)))
        if (!is.call(root)) return(unknown)
        head <- root[[1L]]
        if (is.symbol(head) && as.character(head) %in% c("$", "@", "[[", "[", "(")) {
            if (length(root) < 2L) return(unknown)
            if (include_calls && as.character(head) %in% c("[[", "[") &&
                length(root) == 3L && is.symbol(root[[3L]]))
                indices <- c(indices, as.character(root[[3L]]))
            root <- root[[2L]]
        } else if (is.symbol(head) && as.character(head) %in% c("::", ":::")) return(NULL)
        else if (include_calls) {
            root <- head
        } else return(unknown)
    }
    unknown
}

console_runtime_arguments <- function(params, member_call = FALSE) {
    # Only top-level workspace signatures are keyed by the call name alone.
    # Direct inspection also identifies the root of the inspected path.
    signature <- params$rConsoleRuntimeSignature
    if (member_call || is.null(signature) || !is.null(params$rConsoleRuntimeArgumentRoot)) {
        root <- console_call_path(params$rConsoleCall)$root
        if (is.null(root) || !identical(root, params$rConsoleRuntimeArgumentRoot)) return(NULL)
    }
    if (!is.null(signature)) {
        parsed <- console_parse_signature(signature)
        if (is.null(parsed)) return(NULL)
        return(list(formals = parsed[[2L]]))
    }
    # A names-only request needs just the formal tags for match.call().
    argument_names <- params$rConsoleRuntimeArgumentNames
    if (!is.list(argument_names) || length(argument_names) > 128L ||
        !all(vapply(argument_names, function(name) is.character(name) &&
            length(name) == 1L && !is.na(name) && nzchar(name) &&
            nchar(name, type = "bytes") <= 4096L, logical(1)))) return(NULL)
    argument_names <- vapply(argument_names, identity, character(1))
    if (anyDuplicated(argument_names)) return(NULL)
    list(formals = as.pairlist(setNames(rep(list(NULL), length(argument_names)), argument_names)))
}
