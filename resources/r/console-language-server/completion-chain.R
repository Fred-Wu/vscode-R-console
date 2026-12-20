# Resolve a sequence of named methods using the help database of the same
# installation that owns the live accessor. Only read static Rd sections.
console_chain_methods <- function(chain, owner) {
    if (!identical(owner$status, "method-owner") ||
        !isTRUE(chain$operator %in% c("$", "@"))) return(list())
    package <- owner$packageName
    classes <- unique(vapply(owner$classes, identity, character(1L)))
    methods <- vapply(chain$methods, identity, character(1L))
    if (!grepl("^[A-Za-z][A-Za-z0-9.]*$", package) || !length(classes) ||
        length(classes) > 128L || !length(methods) || length(methods) > 12L) return(list())

    # The live path only verifies a server library entry. Never use a path
    # supplied by an R object to choose which files the server opens.
    dir <- find.package(package, lib.loc = .libPaths(), quiet = TRUE)
    if (length(dir) != 1L || !identical(normalizePath(dir, winslash = "/"),
        chartr("\\", "/", owner$path))) return(list())
    description <- readRDS(file.path(dir, "Meta", "package.rds"))$DESCRIPTION
    if (!identical(description[["Package"]], package) ||
        !identical(description[["Version"]], owner$version)) return(list())

    # Help topics often use Class__method or Class$method. Match each stem
    # to a unique registered class, allowing package prefixes and snake case.
    key <- function(x) tolower(gsub("[_. -]", "", x))
    class_keys <- key(classes)
    short <- classes
    qualified <- startsWith(classes, paste0(package, "_")) |
        startsWith(classes, paste0(package, "."))
    short[qualified] <- substring(classes[qualified], nchar(package) + 2L)
    short_keys <- key(short)
    class_for <- function(text) {
        if (length(text) != 1L || !nzchar(text)) return(NA_character_)
        matches <- classes[key(text) == class_keys | key(text) == short_keys]
        if (length(matches) == 1L) matches else NA_character_
    }
    db <- file.path(dir, "help", package)
    # Open the installed help index once per request. Only the chain and
    # final receiver's topics need to be decompressed.
    help <- new.env(parent = emptyenv())
    base::lazyLoad(db, envir = help, filter = function(topics) {
        if (length(topics) > 20000L) return(rep(FALSE, length(topics)))
        grepl("__", topics, fixed = TRUE) | grepl(chain$operator, topics, fixed = TRUE)
    })
    topics <- ls(help, all.names = TRUE)
    parts <- strsplit(topics, paste0("__|[", chain$operator, "]"))
    keep <- lengths(parts) == 2L
    topics <- topics[keep]
    parts <- parts[keep]
    stems <- vapply(parts, "[[", character(1L), 1L)
    labels <- vapply(parts, "[[", character(1L), 2L)
    keys <- unique(stems)
    receivers <- vapply(keys, class_for, character(1L))[match(stems, keys)]
    catalog <- function(class) {
        hit <- which(receivers == class & grepl("^[A-Za-z.][A-Za-z0-9._]*$", labels))
        if (length(hit) > 256L) return(character())
        names <- labels[hit]
        setNames(topics[hit], names)[!duplicated(names) & !duplicated(names, fromLast = TRUE)]
    }
    section <- function(rd, tag) {
        fields <- Filter(function(x) identical(attr(x, "Rd_tag"), tag), rd)
        if (length(fields) != 1L) return("")
        trimws(paste0(unlist(fields[[1L]], use.names = FALSE), collapse = ""))
    }
    callable <- function(topic) {
        rd <- help[[topic]]
        if (startsWith(section(rd, "\\usage"), paste0(topic, "("))) rd
    }
    class <- owner$className
    for (method in methods) {
        index <- catalog(class)
        if (!method %in% names(index)) return(list())
        rd <- callable(index[[method]])
        value <- section(rd, "\\value")
        # Accept a single declared class. Conditional and prose descriptions
        # cannot establish the next receiver.
        class <- class_for(sub("^(an? )?(object of class )?", "", value, ignore.case = TRUE))
        if (is.na(class)) return(list())
    }
    index <- catalog(class)
    labels <- names(index)[vapply(index, function(topic) !is.null(callable(topic)), logical(1L))]
    lapply(labels, function(label) list(label = label, insertText = paste0(label, "()"),
        kind = languageserver:::CompletionItemKind$Method, detail = class, data = list(type = "member")))
}
