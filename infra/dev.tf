resource "aws_s3_bucket" "dev" {
  bucket = "kanjisurasura-site-dev"
}

resource "aws_s3_bucket_public_access_block" "dev" {
  bucket = aws_s3_bucket.dev.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_policy" "dev" {
  bucket = aws_s3_bucket.dev.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowCloudFrontRead"
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.dev.arn}/*"
      Condition = {
        StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.dev.arn }
      }
    }]
  })
}

resource "aws_cloudfront_origin_access_control" "dev" {
  name                              = "kanjisurasura-site-dev"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_acm_certificate" "dev" {
  region            = "us-east-1"
  domain_name       = "dev.kanjisurasura.com"
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "dev_validation" {
  zone_id = data.aws_route53_zone.site.zone_id
  name    = one(aws_acm_certificate.dev.domain_validation_options).resource_record_name
  type    = one(aws_acm_certificate.dev.domain_validation_options).resource_record_type
  records = [one(aws_acm_certificate.dev.domain_validation_options).resource_record_value]
  ttl     = 60
}

resource "aws_acm_certificate_validation" "dev" {
  region                  = "us-east-1"
  certificate_arn         = aws_acm_certificate.dev.arn
  validation_record_fqdns = [aws_route53_record.dev_validation.fqdn]
}

resource "aws_cloudfront_distribution" "dev" {
  enabled             = true
  aliases             = ["dev.kanjisurasura.com"]
  default_root_object = "index.html"
  price_class         = "PriceClass_200"

  origin {
    origin_id                = "dev-site-bucket"
    domain_name              = aws_s3_bucket.dev.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.dev.id
  }

  default_cache_behavior {
    target_origin_id       = "dev-site-bucket"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = data.aws_cloudfront_cache_policy.caching_optimized.id
    compress               = true
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.dev.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

resource "aws_route53_record" "dev" {
  zone_id = data.aws_route53_zone.site.zone_id
  name    = "dev.kanjisurasura.com"
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.dev.domain_name
    zone_id                = aws_cloudfront_distribution.dev.hosted_zone_id
    evaluate_target_health = false
  }
}
