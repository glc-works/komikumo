// Adapted from https://github.com/mihonapp/mihon
// Copyright The Mihon Open Source Project, Apache-2.0

package eu.kanade.tachiyomi.network

class HttpException(val code: Int) : IllegalStateException("HTTP error $code")
